import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.umask(0o077);

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function bool(value, fallback = false) {
  if (value == null || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

function number(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const dataDir = path.resolve(root, process.env.DATA_DIR || 'data');
const uploadsDir = path.join(dataDir, 'uploads');
const thumbsDir = path.join(dataDir, 'thumbnails');
const framesDir = path.join(dataDir, 'frames');
const partialsDir = path.join(dataDir, 'partials');
const tmpDir = path.join(dataDir, 'tmp');
const backupsDir = path.join(dataDir, 'backups');
const logsDir = path.join(dataDir, 'logs');
const caddyDir = path.join(dataDir, 'caddy');

fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(uploadsDir, { recursive: true });
fs.mkdirSync(thumbsDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(framesDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(partialsDir, { recursive: true });
fs.mkdirSync(tmpDir, { recursive: true });
fs.mkdirSync(backupsDir, { recursive: true });
fs.mkdirSync(logsDir, { recursive: true });
fs.mkdirSync(caddyDir, { recursive: true });

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const secretFile = path.join(dataDir, '.nimbus-secret');
let instanceSecret = process.env.NIMBUS_SECRET;
if (!instanceSecret) {
  try {
    instanceSecret = fs.readFileSync(secretFile, 'utf8').trim();
  } catch {
    instanceSecret = crypto.randomBytes(32).toString('base64url');
    fs.writeFileSync(secretFile, instanceSecret, { mode: 0o600 });
  }
}

export const config = {
  root,
  dataDir,
  uploadsDir,
  thumbsDir,
  framesDir,
  partialsDir,
  tmpDir,
  backupsDir,
  logsDir,
  caddyDir,
  port: number(process.env.PORT, 3000),
  host: String(process.env.HOST || process.env.NIMBUS_HOST || '').trim(),
  publicUrl: (process.env.PUBLIC_URL || '').replace(/\/+$/, ''),
  publicUploads: bool(process.env.NIMBUS_PUBLIC_UPLOADS, false),
  maxUploadBytes: number(process.env.NIMBUS_MAX_UPLOAD_BYTES, 100 * 1024 * 1024),
  storageQuotaBytes: number(process.env.NIMBUS_STORAGE_QUOTA_BYTES, 10 * 1024 * 1024 * 1024),
  defaultFileLimit: number(process.env.NIMBUS_DEFAULT_FILE_LIMIT, 500),
  maxUsers: number(process.env.NIMBUS_MAX_USERS, 100),
  secureCookies: bool(process.env.NIMBUS_SECURE_COOKIES, false),
  chunkSize: number(process.env.NIMBUS_CHUNK_SIZE_BYTES, 4 * 1024 * 1024),
  version: pkg.version,
  secret: instanceSecret,
  sessionCookie: 'nimbus_session',
  sessionTtlMs: 1000 * 60 * 60 * 24 * 30,
  partialTtlMs: 1000 * 60 * 30,
  loginChallengeTtlMs: 1000 * 60 * 5,
  webauthnChallengeTtlMs: 1000 * 60 * 5,
  gitRemote: process.env.NIMBUS_GIT_REMOTE || 'origin',
  gitBranch: process.env.NIMBUS_GIT_BRANCH || 'main',
  githubToken: process.env.NIMBUS_GITHUB_TOKEN || '',
  updateRestartCommand: process.env.NIMBUS_UPDATE_RESTART_CMD || '',
  updateCheckTtlMs: 1000 * 60 * 10,
  caddyVersion: process.env.NIMBUS_CADDY_VERSION || '2.10.2',
  caddyHttpPort: number(process.env.NIMBUS_CADDY_HTTP_PORT, 80),
  caddyHttpsPort: number(process.env.NIMBUS_CADDY_HTTPS_PORT, 443),
};

