import crypto from 'node:crypto';
import { Router } from 'express';
import { config } from './config.js';
import { createSession, db, getSettings, nowIso, publicUser, setSettings, setupRequired } from './db.js';
import { secureCookies } from './auth.js';
import { hashPasswordAsync, MAX_PASSWORD_LENGTH } from './security.js';
import { logger } from './logger.js';

const setupLog = logger.child('setup');

function validateUsername(value) {
  return /^[a-zA-Z0-9._-]{3,32}$/.test(String(value || ''));
}

function validUrl(value) {
  if (!value) return '';
  try {
    const url = new URL(String(value));
    return ['http:', 'https:'].includes(url.protocol) ? url.origin : null;
  } catch {
    return null;
  }
}

export const setupRouter = Router();

setupRouter.get('/status', (req, res) => {
  const settings = getSettings();
  res.json({
    setupRequired: setupRequired(),
    version: config.version,
    siteName: settings.site_name,
    siteUrl: settings.site_url || `${req.protocol}://${req.get('host')}`,
    caddy: {
      mode: settings.caddy_mode,
      enabled: settings.caddy_enabled === '1',
      domain: settings.caddy_domain,
    },
  });
});

setupRouter.post('/', async (req, res, next) => {
  if (!setupRequired()) {
    res.status(409).json({ error: 'Nimbus is already configured' });
    return;
  }
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');
  const displayName = String(req.body?.displayName || '').trim().slice(0, 64);
  const email = String(req.body?.email || '').trim().slice(0, 160);
  const siteName = String(req.body?.siteName || 'Nimbus').trim().slice(0, 64) || 'Nimbus';
  const rawSiteUrl = String(req.body?.siteUrl || '').trim();
  const siteUrl = validUrl(rawSiteUrl);
  const caddyMode = ['none', 'managed', 'external'].includes(req.body?.caddyMode)
    ? req.body.caddyMode
    : 'none';
  const caddyDomain = String(req.body?.caddyDomain || '').trim().toLowerCase().slice(0, 253);
  const caddyEmail = String(req.body?.caddyEmail || '').trim().slice(0, 160);

  if (!validateUsername(username)) {
    res.status(400).json({ error: 'username must be 3-32 characters using letters, numbers, dots, dashes, or underscores' });
    return;
  }
  if (password.length < 8) {
    res.status(400).json({ error: 'password must be at least 8 characters' });
    return;
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    res.status(400).json({ error: `password must be at most ${MAX_PASSWORD_LENGTH} characters` });
    return;
  }
  if (siteUrl === null) {
    res.status(400).json({ error: 'site URL must be a valid http(s) origin' });
    return;
  }
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    res.status(400).json({ error: 'email address is invalid' });
    return;
  }
  if (caddyMode === 'managed' && !caddyDomain) {
    res.status(400).json({ error: 'a domain is required for managed Caddy' });
    return;
  }

  const defaults = getSettings();
  const passwordHash = await hashPasswordAsync(password);
  const userId = `usr_${cryptoRandom()}`;
  const insert = db.prepare(
    `INSERT INTO users (
      id, username, password_hash, role, status, email, display_name,
      quota_bytes, max_upload_bytes, file_limit, must_change_password,
      created_at, updated_at
    ) VALUES (?, ?, ?, 'admin', 'active', ?, ?, ?, ?, ?, 0, ?, ?)`,
  );
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!setupRequired()) {
      db.exec('ROLLBACK');
      res.status(409).json({ error: 'Nimbus is already configured' });
      return;
    }
    insert.run(
      userId,
      username,
      passwordHash,
      email || null,
      displayName || null,
      Number(defaults.default_quota_bytes || config.storageQuotaBytes),
      Number(defaults.default_max_upload_bytes || config.maxUploadBytes),
      Number(defaults.default_file_limit || config.defaultFileLimit),
      nowIso(),
      nowIso(),
    );

    setSettings({
      site_name: siteName,
      site_url: siteUrl || '',
      caddy_mode: caddyMode,
      caddy_enabled: caddyMode === 'managed' ? '1' : '0',
      caddy_domain: caddyDomain,
      caddy_email: caddyEmail,
      max_users: defaults.max_users || String(config.maxUsers),
      default_quota_bytes: defaults.default_quota_bytes || String(config.storageQuotaBytes),
      default_max_upload_bytes: defaults.default_max_upload_bytes || String(config.maxUploadBytes),
      default_file_limit: defaults.default_file_limit || String(config.defaultFileLimit),
    });
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    next(error);
    return;
  }

  const sessionId = createSession(userId, req.headers['user-agent'], req.ip || '');
  res.cookie(config.sessionCookie, sessionId, {
    httpOnly: true,
    sameSite: 'lax',
    secure: secureCookies(req),
    path: '/',
    maxAge: config.sessionTtlMs,
  });

  let caddy = null;
  if (caddyMode === 'managed') {
    try {
      const { applyCaddyConfig } = await import('./caddy.js');
      caddy = await applyCaddyConfig({
        domain: caddyDomain,
        email: caddyEmail,
        enabled: true,
      });
    } catch (error) {
      caddy = { ok: false, error: error.message };
      setupLog.error('managed caddy setup failed', { error: error.message });
    }
  }

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  req.user = user;
  req.auditUser = user;
  setupLog.info('initial administrator created', { userId, username, siteUrl });
  res.status(201).json({
    user: publicUser(user),
    caddy,
    setupRequired: false,
    siteUrl: siteUrl || `${req.protocol}://${req.get('host')}`,
  });
});

function cryptoRandom() {
  return crypto.randomBytes(9).toString('base64url');
}
