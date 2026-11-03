import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const jobFile = process.env.NIMBUS_UPDATE_JOB_FILE || path.join(root, 'data', 'update-job.json');
const logFile = process.env.NIMBUS_UPDATE_LOG || path.join(root, 'data', 'logs', 'update.log');
const parentPid = Number(process.env.NIMBUS_UPDATE_PARENT_PID || 0);
const remote = process.env.NIMBUS_UPDATE_REMOTE || 'origin';
const branch = process.env.NIMBUS_UPDATE_BRANCH || 'main';
const restartCommand = process.env.NIMBUS_UPDATE_RESTART_CMD || '';
const port = Number(process.env.PORT || 3000);
const githubToken = process.env.NIMBUS_GITHUB_TOKEN || '';
const safeEnv = { ...process.env };
delete safeEnv.NIMBUS_GITHUB_TOKEN;
delete safeEnv.NIMBUS_SECRET;
delete safeEnv.GIT_CONFIG_COUNT;
delete safeEnv.GIT_CONFIG_KEY_0;
delete safeEnv.GIT_CONFIG_VALUE_0;

function log(message) {
  // The server redirects this process's stdio to the job log, so console output
  // and child command output share one clean, ordered stream.
  console.log(`[${new Date().toISOString()}] ${message}`);
}

function readJob() {
  try {
    return JSON.parse(fs.readFileSync(jobFile, 'utf8'));
  } catch {
    return {};
  }
}

function writeJob(patch) {
  const next = { ...readJob(), ...patch };
  fs.writeFileSync(jobFile, JSON.stringify(next, null, 2));
  return next;
}

function gitAuthEnv() {
  const token = githubToken;
  if (!token) return {};
  const header = `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: header,
  };
}

function run(command, args, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    log(`$ ${command} ${args.join(' ')}`);
    const env = { ...safeEnv, ...extraEnv };
    if (command === 'git') Object.assign(env, gitAuthEnv());
    const child = spawn(command, args, {
      cwd: root,
      stdio: 'inherit',
      env,
    });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} ${args.join(' ')} exited with code ${code}`));
    });
  });
}

async function waitForShutdown() {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (!parentPid || !isAlive(parentPid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return false;
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function serverHealthy() {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(1500),
    });
    return response.ok;
  } catch {
    return false;
  }
}

async function restart() {
  writeJob({ status: 'restarting', step: 'restarting server', updatedAt: new Date().toISOString() });
  log('build complete; restarting Nimbus');
  if (restartCommand) {
    log('running configured restart command');
    const child = spawn('/bin/sh', ['-c', restartCommand], {
      cwd: root,
      detached: true,
      stdio: 'ignore',
      env: process.env,
    });
    child.unref();
    return;
  }
  if (parentPid) {
    log(`sending SIGTERM to parent ${parentPid}`);
    try {
      process.kill(parentPid, 'SIGTERM');
    } catch (error) {
      log(`parent signal failed: ${error.message}`);
    }
  }
  await waitForShutdown();
  if (parentPid && isAlive(parentPid)) {
    log('parent did not stop in time; sending SIGKILL');
    try {
      process.kill(parentPid, 'SIGKILL');
    } catch (error) {
      log(`parent kill failed: ${error.message}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (await serverHealthy()) {
      log('supervisor restarted Nimbus; update complete');
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  log('starting a fresh Nimbus process');
  const out = fs.openSync(logFile, 'a');
  const child = spawn(process.execPath, ['scripts/start.mjs'], {
    cwd: root,
    detached: true,
    stdio: ['ignore', out, out],
    env: process.env,
  });
  child.unref();
  fs.closeSync(out);
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (await serverHealthy()) {
      log('Nimbus is healthy after restart');
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error('Nimbus did not become healthy after restart');
}

async function main() {
  writeJob({ status: 'running', step: 'fetching', updatedAt: new Date().toISOString() });
  log(`running update for ${remote}/${branch}`);
  await run('git', ['fetch', remote, branch, '--prune']);
  writeJob({ step: 'applying', updatedAt: new Date().toISOString() });
  await run('git', ['merge', '--ff-only', `${remote}/${branch}`]);
  writeJob({ step: 'installing', updatedAt: new Date().toISOString() });
  await run(
    process.platform === 'win32' ? 'npm.cmd' : 'npm',
    ['ci', '--include=dev', '--no-audit', '--no-fund'],
    { NODE_ENV: 'development' },
  );
  writeJob({ step: 'building', updatedAt: new Date().toISOString() });
  await run(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], {
    NODE_ENV: 'production',
  });
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const toCommit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root }).toString().trim();
  writeJob({
    toVersion: pkg.version,
    toCommit,
    step: 'restarting',
    updatedAt: new Date().toISOString(),
  });
  await restart();
  writeJob({
    status: 'success',
    step: 'complete',
    toVersion: pkg.version,
    behind: 0,
    ahead: 0,
    available: false,
    finishedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    error: null,
  });
  log(`update complete: ${pkg.version}`);
}

main().catch((error) => {
  log(`update failed: ${error.stack || error.message}`);
  writeJob({
    status: 'failed',
    step: 'failed',
    error: error.message,
    finishedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  process.exitCode = 1;
});
