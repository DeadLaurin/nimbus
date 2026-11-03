import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { Router } from 'express';
import * as tar from 'tar';
import { config } from './config.js';
import { getSetting, getSettings, setSetting, setSettings } from './db.js';
import { requireAdmin } from './auth.js';
import { logger } from './logger.js';

const execFileAsync = promisify(execFile);
const caddyLog = logger.child('caddy');
const binaryPath = path.join(config.caddyDir, 'caddy');
const configPath = path.join(config.caddyDir, 'Caddyfile');
const pidPath = path.join(config.caddyDir, 'caddy.pid');
const processLog = path.join(config.logsDir, 'caddy.log');
let cachedVersion = '';

function platformAsset() {
  const arch = { x64: 'amd64', arm64: 'arm64', arm: 'armv7' }[process.arch];
  const platform = process.platform === 'darwin' ? 'darwin' : process.platform === 'linux' ? 'linux' : null;
  if (!arch || !platform) return null;
  return `caddy_${config.caddyVersion}_${platform}_${arch}.tar.gz`;
}

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch {
    return false;
  }
}

function readPid() {
  try {
    const pid = Number(fs.readFileSync(pidPath, 'utf8').trim());
    return pidAlive(pid) ? pid : null;
  } catch {
    return null;
  }
}

export function normalizeCaddyDomain(value) {
  const host = String(value || '').trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase();
  if (!host || host.length > 253) throw new Error('a valid Caddy domain is required');
  if (!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host)) {
    throw new Error('Caddy domain must be a bare hostname or IP address');
  }
  return host;
}

export function buildCaddyfile({ domain, email }) {
  const host = normalizeCaddyDomain(domain);
  const cleanEmail = String(email || '').trim();
  if (cleanEmail && (!/^[^@\s{}]+@[^@\s{}]+\.[^@\s{}]+$/.test(cleanEmail) || cleanEmail.length > 160)) {
    throw new Error('Caddy email address is invalid');
  }
  const local = host === 'localhost' || host.startsWith('127.') || host.endsWith('.local');
  const global = ['  admin off'];
  if (cleanEmail) global.push(`  email ${cleanEmail}`);
  if (config.caddyHttpPort !== 80) global.push(`  http_port ${config.caddyHttpPort}`);
  if (config.caddyHttpsPort !== 443) global.push(`  https_port ${config.caddyHttpsPort}`);
  return `{\n${global.join('\n')}\n}\n\n${host} {
${local ? '  tls internal\n' : ''}  encode zstd gzip
  reverse_proxy 127.0.0.1:${config.port}
  header {
    -Server
  }
  log {
    output file ${path.join(config.logsDir, 'caddy-access.log')}
    format json
  }
}
`;
}

export function caddyStatus() {
  const pid = readPid();
  return {
    mode: getSetting('caddy_mode', 'none'),
    enabled: getSetting('caddy_enabled') === '1',
    domain: getSetting('caddy_domain', ''),
    email: getSetting('caddy_email', ''),
    binaryPresent: fs.existsSync(binaryPath),
    binaryPath,
    version: cachedVersion || null,
    running: Boolean(pid),
    pid,
    configPath,
    configPresent: fs.existsSync(configPath),
    logPath: processLog,
    platform: process.platform,
    arch: process.arch,
  };
}

export async function stopCaddy() {
  const pid = readPid();
  if (!pid) {
    try {
      fs.rmSync(pidPath, { force: true });
    } catch {
      // Ignore stale pid cleanup errors.
    }
    return { stopped: false };
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch (error) {
    caddyLog.warn('caddy stop signal failed', { pid, error: error.message });
  }
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (!pidAlive(pid)) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  fs.rmSync(pidPath, { force: true });
  caddyLog.info('caddy stopped', { pid });
  return { stopped: true };
}

export async function installCaddy() {
  if (fs.existsSync(binaryPath)) {
    cachedVersion = (await execFileAsync(binaryPath, ['version'])).stdout.trim();
    return { installed: true, version: cachedVersion, binaryPath };
  }
  const asset = platformAsset();
  if (!asset) {
    throw new Error(`managed Caddy is not supported on ${process.platform}/${process.arch}`);
  }
  const base = `https://github.com/caddyserver/caddy/releases/download/v${config.caddyVersion}`;
  caddyLog.info('downloading caddy', { asset, version: config.caddyVersion });
  const response = await fetch(`${base}/${asset}`, { redirect: 'follow' });
  if (!response.ok) throw new Error(`Caddy download failed (${response.status})`);
  const buffer = Buffer.from(await response.arrayBuffer());

  const checksumResponse = await fetch(`${base}/caddy_${config.caddyVersion}_checksums.txt`);
  if (!checksumResponse.ok) throw new Error('Could not download Caddy checksums');
  const checksumText = await checksumResponse.text();
  const checksumLine = checksumText
    .split(/\r?\n/)
    .find((line) => line.trim().endsWith(`  ${asset}`));
  if (!checksumLine) throw new Error('Caddy checksum for this platform was not found');
  const expected = checksumLine.trim().split(/\s+/)[0].toLowerCase();
  const actual = crypto.createHash('sha512').update(buffer).digest('hex');
  if (expected !== actual) throw new Error('Caddy download failed checksum verification');

  const temp = path.join(config.tmpDir, `caddy-${Date.now()}`);
  await fsp.mkdir(temp, { recursive: true });
  const archive = path.join(temp, asset);
  try {
    await fsp.writeFile(archive, buffer);
    await tar.x({ file: archive, cwd: temp, gzip: true });
    const extracted = path.join(temp, 'caddy');
    if (!fs.existsSync(extracted)) throw new Error('Caddy binary was missing from the archive');
    await fsp.copyFile(extracted, binaryPath);
    await fsp.chmod(binaryPath, 0o755);
  } finally {
    await fsp.rm(temp, { recursive: true, force: true });
  }
  cachedVersion = (await execFileAsync(binaryPath, ['version'])).stdout.trim();
  caddyLog.info('caddy installed', { version: cachedVersion, asset });
  return { installed: true, version: cachedVersion, binaryPath };
}

export async function applyCaddyConfig({ domain, email, enabled = true }) {
  if (!enabled) {
    await stopCaddy();
    setSettings({ caddy_enabled: '0' });
    return { ...caddyStatus(), ok: true };
  }
  const cleanDomain = normalizeCaddyDomain(domain);
  if (!fs.existsSync(binaryPath)) {
    await installCaddy();
  }
  const configText = buildCaddyfile({ domain: cleanDomain, email });
  await fsp.writeFile(configPath, configText, { mode: 0o644 });
  await fsp.appendFile(
    processLog,
    `${new Date().toISOString()} INFO applying managed Caddy for ${cleanDomain}\n`,
  );

  const caddyEnv = { PATH: process.env.PATH, HOME: config.dataDir, LANG: process.env.LANG, TZ: process.env.TZ };
  await execFileAsync(binaryPath, ['fmt', '--overwrite', configPath], { env: caddyEnv });
  const validation = await execFileAsync(
    binaryPath,
    ['validate', '--config', configPath, '--adapter', 'caddyfile'],
    { env: caddyEnv },
  ).catch((error) => {
    throw new Error(`Caddyfile validation failed: ${error.stderr || error.message}`);
  });
  if (validation.stderr) {
    await fsp.appendFile(processLog, `${new Date().toISOString()} WARN ${validation.stderr}\n`);
  }

  await stopCaddy();
  const out = fs.openSync(processLog, 'a');
  const child = spawn(
    binaryPath,
    ['run', '--config', configPath, '--adapter', 'caddyfile'],
    {
      detached: true,
      stdio: ['ignore', out, out],
      env: caddyEnv,
    },
  );
  child.unref();
  fs.writeFileSync(pidPath, String(child.pid));
  fs.closeSync(out);
  await new Promise((resolve) => setTimeout(resolve, 400));
  if (!pidAlive(child.pid)) {
    throw new Error('Caddy exited immediately; check the Caddy log in Admin → Server');
  }
  setSettings({
    caddy_enabled: '1',
    caddy_mode: 'managed',
    caddy_domain: cleanDomain,
    caddy_email: email || '',
    site_url: `https://${cleanDomain}`,
  });
  caddyLog.info('caddy started', { pid: child.pid, domain: cleanDomain });
  return { ...caddyStatus(), ok: true };
}

export async function ensureCaddyOnBoot() {
  const settings = getSettings();
  if (settings.caddy_enabled !== '1' || settings.caddy_mode !== 'managed') return;
  if (readPid()) return;
  if (!fs.existsSync(binaryPath)) {
    caddyLog.warn('managed Caddy enabled but binary is missing; install it from Admin → Server');
    return;
  }
  try {
    await applyCaddyConfig({
      domain: settings.caddy_domain,
      email: settings.caddy_email,
      enabled: true,
    });
  } catch (error) {
    caddyLog.error('caddy did not start on boot', { error: error.message });
  }
}

export function readCaddyLog(lines = 200) {
  if (!fs.existsSync(processLog)) return '';
  const content = fs.readFileSync(processLog, 'utf8');
  return content.split(/\r?\n/).slice(-Math.max(10, Math.min(2000, lines))).join('\n');
}

export const caddyRouter = Router();
caddyRouter.use(requireAdmin);

caddyRouter.get('/', (_req, res) => {
  res.json({ caddy: caddyStatus() });
});

caddyRouter.post('/install', async (_req, res, next) => {
  try {
    const result = await installCaddy();
    res.json({ installed: true, ...result, caddy: caddyStatus() });
  } catch (error) {
    next(error);
  }
});

caddyRouter.post('/configure', async (req, res, next) => {
  try {
    const domain = String(req.body?.domain || getSetting('caddy_domain') || '').trim();
    const email = String(req.body?.email ?? getSetting('caddy_email') ?? '').trim();
    const enabled = req.body?.enabled !== false;
    const result = await applyCaddyConfig({ domain, email, enabled });
    res.json({ caddy: result });
  } catch (error) {
    next(error);
  }
});

caddyRouter.post('/start', async (_req, res, next) => {
  try {
    const settings = getSettings();
    const result = await applyCaddyConfig({
      domain: settings.caddy_domain,
      email: settings.caddy_email,
      enabled: true,
    });
    res.json({ caddy: result });
  } catch (error) {
    next(error);
  }
});

caddyRouter.post('/stop', async (_req, res, next) => {
  try {
    await stopCaddy();
    setSetting('caddy_enabled', '0');
    res.json({ caddy: caddyStatus() });
  } catch (error) {
    next(error);
  }
});

caddyRouter.get('/logs', (req, res) => {
  res.json({ log: readCaddyLog(Number(req.query.lines) || 200) });
});
