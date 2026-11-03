import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { config } from './config.js';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const configuredLevel = String(process.env.NIMBUS_LOG_LEVEL || 'info').toLowerCase();
const minimum = LEVELS[configuredLevel] || LEVELS.info;
const ring = [];
const events = new EventEmitter();
events.setMaxListeners(50);

const REDACT_KEYS = /(password|passwd|secret|token|authorization|cookie|credential|publickey|recovery)/i;

function redact(value, depth = 0) {
  if (depth > 4) return '[deep]';
  if (value == null) return value;
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => redact(item, depth + 1));
  if (typeof value === 'object') {
    const output = {};
    for (const [key, item] of Object.entries(value)) {
      output[key] = REDACT_KEYS.test(key) ? '[redacted]' : redact(item, depth + 1);
    }
    return output;
  }
  if (typeof value === 'string' && value.length > 500) return `${value.slice(0, 500)}…`;
  return value;
}

function logFilePath(date = new Date()) {
  const day = date.toISOString().slice(0, 10);
  return path.join(config.logsDir, `nimbus-${day}.log`);
}

function emit(level, scope, message, meta = {}) {
  if (LEVELS[level] < minimum && level !== 'error') return null;
  const entry = {
    id: crypto.randomUUID(),
    at: new Date().toISOString(),
    level,
    scope,
    message: String(message),
    meta: redact(meta),
  };
  ring.push(entry);
  if (ring.length > 1500) ring.splice(0, ring.length - 1500);

  const suffix = Object.keys(entry.meta || {}).length ? ` ${JSON.stringify(entry.meta)}` : '';
  const line = `${entry.at} ${level.toUpperCase().padEnd(5)} [${scope}] ${entry.message}${suffix}`;
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);

  try {
    fs.appendFile(logFilePath(), `${JSON.stringify(entry)}\n`, () => {});
  } catch {
    // A logging failure must never take down the server.
  }
  events.emit('log', entry);
  return entry;
}

export const logger = {
  debug: (message, meta = {}, scope = 'app') => emit('debug', scope, message, meta),
  info: (message, meta = {}, scope = 'app') => emit('info', scope, message, meta),
  warn: (message, meta = {}, scope = 'app') => emit('warn', scope, message, meta),
  error: (message, meta = {}, scope = 'app') => emit('error', scope, message, meta),
  child(scope) {
    return {
      debug: (message, meta) => emit('debug', scope, message, meta),
      info: (message, meta) => emit('info', scope, message, meta),
      warn: (message, meta) => emit('warn', scope, message, meta),
      error: (message, meta) => emit('error', scope, message, meta),
    };
  },
  events,
  ring: () => ring.slice(),
  recent({ limit = 200, level = '', q = '' } = {}) {
    const max = Math.min(1000, Math.max(1, Number(limit) || 200));
    const threshold = LEVELS[level] || 0;
    const search = String(q).toLowerCase();
    return ring
      .filter((entry) => !threshold || LEVELS[entry.level] >= threshold)
      .filter(
        (entry) =>
          !search ||
          entry.message.toLowerCase().includes(search) ||
          entry.scope.toLowerCase().includes(search) ||
          JSON.stringify(entry.meta).toLowerCase().includes(search),
      )
      .slice(-max)
      .reverse();
  },
  clearMemory() {
    ring.length = 0;
  },
  filePath: logFilePath,
};

export function requestLogger(req, res, next) {
  const started = process.hrtime.bigint();
  const requestId = req.headers['x-request-id'] || crypto.randomUUID();
  res.setHeader('X-Request-Id', requestId);
  res.on('finish', () => {
    if (!req.originalUrl.startsWith('/api/')) return;
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    const safeUrl = req.originalUrl.replace(/\/api\/invites\/[^/]+\/register/, '/api/invites/[redacted]/register');
    const entry = {
      requestId,
      method: req.method,
      path: safeUrl,
      status: res.statusCode,
      durationMs: Math.round(ms * 10) / 10,
      userId: req.user?.id || null,
      ip: req.ip,
    };
    const util = logger.child('http');
    if (res.statusCode >= 500) util.error('request failed', entry);
    else if (res.statusCode === 401 && safeUrl === '/api/auth/me') util.debug('session probe', entry);
    else if (res.statusCode >= 400) util.warn('request rejected', entry);
    else util.debug('request completed', entry);
  });
  next();
}
