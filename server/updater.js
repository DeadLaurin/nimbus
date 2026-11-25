import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { Router } from 'express';
import { config } from './config.js';
import { getSettings } from './db.js';
import { requireAdmin } from './auth.js';
import { createBackup } from './backups.js';
import { logger } from './logger.js';

const execFileAsync = promisify(execFile);
const updateLog = logger.child('updater');
const jobFile = path.join(config.dataDir, 'update-job.json');
const jobLog = path.join(config.logsDir, 'update.log');
const lockFile = path.join(config.dataDir, 'update.lock');
const LOCK_STALE_MS = 30 * 60_000;
// Guards the whole startUpdate() critical section inside this process, so two
// concurrent /apply requests (or an auto-update tick) cannot both launch a job.
let updateStarting = false;

function gitAuthEnv() {
  if (!config.githubToken) return {};
  const header = `Authorization: Basic ${Buffer.from(`x-access-token:${config.githubToken}`).toString('base64')}`;
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: header,
  };
}

export function validateUpdateRefs(remote, branch) {
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(String(remote || '')) || String(remote).startsWith('-')) {
    throw new Error('update remote must be a configured remote name');
  }
  if (!/^[A-Za-z0-9._/-]{1,200}$/.test(String(branch || '')) || String(branch).startsWith('-') || String(branch).includes('..')) {
    throw new Error('update branch is invalid');
  }
}

async function git(args, options = {}) {
  return execFileAsync('git', args, {
    cwd: config.root,
    timeout: options.timeout || 30_000,
    maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env, ...gitAuthEnv() },
  });
}

function readJob() {
  try {
    return JSON.parse(fs.readFileSync(jobFile, 'utf8'));
  } catch {
    return null;
  }
}

function writeJob(value) {
  fs.writeFileSync(jobFile, JSON.stringify(value, null, 2));
  return value;
}

function runningJob(job) {
  return Boolean(job && ['queued', 'running', 'restarting'].includes(job.status));
}

/**
 * Atomically take the cross-process update lock.
 * Returns a file descriptor on success, or null when another process holds it.
 */
function acquireUpdateLock() {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const fd = fs.openSync(lockFile, 'wx', 0o600);
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
      } catch {
        // The lock itself is what matters; metadata is best effort.
      }
      return fd;
    } catch (error) {
      if (error.code === 'ENOENT') {
        try {
          fs.mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
          continue;
        } catch {
          throw error;
        }
      }
      if (error.code !== 'EEXIST') throw error;
      let stale = false;
      try {
        stale = Date.now() - fs.statSync(lockFile).mtimeMs > LOCK_STALE_MS;
      } catch {
        // Lock vanished between open and stat: retry immediately.
        continue;
      }
      if (!stale) return null;
      try {
        fs.unlinkSync(lockFile);
      } catch {
        // Another process may have cleared it first; retry.
      }
    }
  }
  return null;
}

function releaseUpdateLock(fd) {
  if (fd === null || fd === undefined) return;
  try {
    // Only remove the lock if it is still the one we created.
    const held = fs.fstatSync(fd);
    const current = fs.statSync(lockFile);
    if (held.ino === current.ino && held.dev === current.dev) fs.unlinkSync(lockFile);
  } catch {
    // Lock already gone.
  }
  try {
    fs.closeSync(fd);
  } catch {
    // Ignore close failures.
  }
}

function gitSupported() {
  return fs.existsSync(path.join(config.root, '.git'));
}

export async function getUpdateStatus() {
  const settings = getSettings();
  const job = readJob();
  const status = {
    supported: gitSupported(),
    enabled: settings.updates_enabled === '1',
    autoUpdate: settings.auto_update === '1',
    branch: settings.update_branch || config.gitBranch,
    remote: settings.update_remote || config.gitRemote,
    version: config.version,
    commit: null,
    branchName: null,
    dirty: false,
    behind: null,
    ahead: null,
    available: null,
    latest: null,
    checkedAt: null,
    job,
    jobLog: job?.logFile || jobLog,
    restartMode: config.updateRestartCommand ? 'restart-command' : 'self-restart',
    supervisedRestart: Boolean(config.updateRestartCommand),
    container: fs.existsSync('/.dockerenv'),
  };
  if (!status.supported) return status;
  try {
    validateUpdateRefs(status.remote, status.branch);
    const [commit, branchName, porcelain, remoteUrl] = await Promise.all([
      git(['rev-parse', '--short', 'HEAD']),
      git(['rev-parse', '--abbrev-ref', 'HEAD']),
      git(['status', '--porcelain']),
      git(['remote', 'get-url', status.remote]).catch(() => ({ stdout: '' })),
    ]);
    status.commit = commit.stdout.trim();
    status.branchName = branchName.stdout.trim();
    status.dirty = Boolean(porcelain.stdout.trim());
    status.remoteUrl = remoteUrl.stdout.trim().replace(/\/\/[^/@]+@/, '//***@') || null;
    if (job?.checkedAt) {
      const completed = job.status === 'success';
      status.behind = completed ? 0 : job.behind;
      status.ahead = completed ? 0 : job.ahead;
      status.available = completed ? false : job.available;
      status.latest = job.latest;
      status.checkedAt = job.checkedAt;
    }
  } catch (error) {
    status.error = error.message;
  }
  return status;
}

export async function checkForUpdate() {
  const status = await getUpdateStatus();
  if (!status.supported) {
    const error = new Error('update checks require a git checkout');
    error.status = 400;
    throw error;
  }
  validateUpdateRefs(status.remote, status.branch);
  const remoteRef = `${status.remote}/${status.branch}`;
  await git(['fetch', status.remote, status.branch, '--prune'], { timeout: 60_000 });
  const [behind, ahead, latest] = await Promise.all([
    git(['rev-list', '--count', `HEAD..${remoteRef}`]),
    git(['rev-list', '--count', `${remoteRef}..HEAD`]),
    git(['log', '-1', '--format=%h %s', remoteRef]),
  ]);
  const info = {
    ...status,
    behind: Number(behind.stdout.trim()),
    ahead: Number(ahead.stdout.trim()),
    available: Number(behind.stdout.trim()) > 0,
    latest: latest.stdout.trim(),
    checkedAt: new Date().toISOString(),
  };
  const currentJob = readJob();
  if (currentJob) {
    writeJob({
      ...currentJob,
      behind: info.behind,
      ahead: info.ahead,
      available: info.available,
      latest: info.latest,
      checkedAt: info.checkedAt,
    });
  } else {
    writeJob({
      id: null,
      status: 'idle',
      behind: info.behind,
      ahead: info.ahead,
      available: info.available,
      latest: info.latest,
      checkedAt: info.checkedAt,
    });
  }
  return info;
}

export async function startUpdate() {
  if (updateStarting) {
    const error = new Error('an update is already starting');
    error.status = 409;
    throw error;
  }
  updateStarting = true;
  let lockFd = null;
  try {
    lockFd = acquireUpdateLock();
    if (lockFd === null) {
      const error = new Error('an update is already starting');
      error.status = 409;
      throw error;
    }
    return await runUpdate();
  } finally {
    updateStarting = false;
    releaseUpdateLock(lockFd);
  }
}

async function runUpdate() {
  const settings = getSettings();
  if (settings.updates_enabled !== '1') {
    const error = new Error('web updates are disabled in server settings');
    error.status = 403;
    throw error;
  }
  if (!gitSupported()) {
    const error = new Error('updates require Nimbus to run from a git checkout');
    error.status = 400;
    throw error;
  }
  if (fs.existsSync('/.dockerenv')) {
    const error = new Error('in-container self updates are disabled; rebuild the image instead');
    error.status = 409;
    throw error;
  }
  const current = readJob();
  if (runningJob(current)) {
    const error = new Error('an update is already running');
    error.status = 409;
    throw error;
  }
  const status = await checkForUpdate();
  if (status.dirty) {
    const error = new Error('the working tree has local changes; commit or stash them before updating');
    error.status = 409;
    throw error;
  }
  if (!status.available) {
    const error = new Error('Nimbus is already up to date');
    error.status = 409;
    throw error;
  }

  const backup = await createBackup({ label: 'pre-update' });
  const job = {
    id: crypto.randomUUID(),
    status: 'queued',
    step: 'preparing',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    fromVersion: config.version,
    toVersion: null,
    toCommit: null,
    behind: status.behind,
    ahead: status.ahead,
    latest: status.latest,
    checkedAt: status.checkedAt,
    logFile: jobLog,
    backup: backup.name,
    error: null,
  };
  writeJob(job);
  fs.appendFileSync(
    jobLog,
    `\n[${new Date().toISOString()}] update ${job.id} starting: ${status.behind} commit(s) behind ${status.remote}/${status.branch}\n`,
  );
  const out = fs.openSync(jobLog, 'a');
  const child = spawn(process.execPath, ['scripts/update.mjs'], {
    cwd: config.root,
    detached: true,
    stdio: ['ignore', out, out],
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      NODE_ENV: process.env.NODE_ENV,
      PORT: process.env.PORT,
      NIMBUS_GITHUB_TOKEN: config.githubToken,
      NIMBUS_UPDATE_JOB_FILE: jobFile,
      NIMBUS_UPDATE_LOG: jobLog,
      NIMBUS_UPDATE_PARENT_PID: String(process.pid),
      NIMBUS_UPDATE_REMOTE: status.remote,
      NIMBUS_UPDATE_BRANCH: status.branch,
      NIMBUS_UPDATE_RESTART_CMD: config.updateRestartCommand,
      NIMBUS_UPDATE_BACKUP: backup.name,
    },
  });
  child.unref();
  fs.closeSync(out);
  updateLog.info('update job started', { jobId: job.id, behind: status.behind, backup: backup.name });
  return { job, backup: backup.name };
}

export async function reconcileUpdateJob() {
  const job = readJob();
  if (!job || !['queued', 'running', 'restarting'].includes(job.status)) return job;
  const status = await getUpdateStatus();
  const target = job.toCommit || (job.latest ? String(job.latest).split(/\s+/)[0] : null);
  if (target && status.commit === target) {
    const finished = writeJob({
      ...job,
      status: 'success',
      step: 'complete',
      behind: 0,
      ahead: 0,
      available: false,
      finishedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      error: null,
    });
    updateLog.info('reconciled update job after restart', { jobId: job.id, commit: target });
    return finished;
  }
  const age = Date.now() - new Date(job.updatedAt || job.startedAt || 0).getTime();
  if (age > 30 * 60_000) {
    const failed = writeJob({
      ...job,
      status: 'failed',
      step: 'interrupted',
      finishedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      error: 'update job was interrupted before the new server became healthy',
    });
    updateLog.warn('stale update job marked failed', { jobId: job.id });
    return failed;
  }
  return job;
}

export function readUpdateJob() {
  const job = readJob();
  let log = '';
  try {
    log = fs.readFileSync(jobLog, 'utf8').split(/\r?\n/).slice(-300).join('\n');
  } catch {
    // No log yet.
  }
  return { job, log };
}

async function autoUpdateTick() {
  const settings = getSettings();
  if (settings.updates_enabled !== '1' || settings.auto_update !== '1') return;
  if (runningJob(readJob())) return;
  try {
    const status = await checkForUpdate();
    if (!status.available || status.dirty || status.ahead > 0) return;
    updateLog.info('automatic update starting', { behind: status.behind });
    await startUpdate();
  } catch (error) {
    updateLog.warn('automatic update check failed', { error: error.message });
  }
}

export function startUpdateScheduler() {
  const first = setTimeout(autoUpdateTick, 10 * 60_000);
  first.unref?.();
  const timer = setInterval(autoUpdateTick, 6 * 60 * 60_000);
  timer.unref?.();
}

export const updateRouter = Router();
updateRouter.use(requireAdmin);

updateRouter.get('/', async (_req, res, next) => {
  try {
    res.json(await getUpdateStatus());
  } catch (error) {
    next(error);
  }
});

updateRouter.post('/check', async (_req, res, next) => {
  try {
    res.json(await checkForUpdate());
  } catch (error) {
    next(error);
  }
});

updateRouter.post('/apply', async (_req, res, next) => {
  try {
    res.json(await startUpdate());
  } catch (error) {
    next(error);
  }
});

updateRouter.get('/job', (_req, res) => {
  res.json(readUpdateJob());
});
