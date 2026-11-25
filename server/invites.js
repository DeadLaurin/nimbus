import crypto from 'node:crypto';
import { Router } from 'express';
import { config } from './config.js';
import { createSession, db, getSetting, getSettings, nowIso, publicUser } from './db.js';
import { requireAdmin, rateLimitAllowed, recordRateLimit, sessionCookie } from './auth.js';
import { hashPasswordAsync, MAX_PASSWORD_LENGTH, randomId, randomToken } from './security.js';
import { publicBaseUrl } from './site.js';
import { logger } from './logger.js';

const inviteLog = logger.child('invites');

function normalizeCode(value) {
  return String(value || '').trim();
}

function inviteState(invite) {
  if (!invite) return { valid: false, reason: 'Invite not found' };
  if (invite.revoked_at) return { valid: false, reason: 'Invite was revoked' };
  if (invite.expires_at && new Date(invite.expires_at).getTime() <= Date.now()) {
    return { valid: false, reason: 'Invite expired' };
  }
  if (invite.max_uses > 0 && invite.uses >= invite.max_uses) {
    return { valid: false, reason: 'Invite has no uses left' };
  }
  if (getSetting('lockdown') === '1') return { valid: false, reason: 'Lockdown is active' };
  if (getSetting('invites_enabled') === '0') return { valid: false, reason: 'Registration is disabled' };
  return { valid: true, reason: null };
}

function serializeInvite(req, invite) {
  const state = inviteState(invite);
  const remaining = invite.max_uses > 0 ? Math.max(0, invite.max_uses - invite.uses) : null;
  return {
    id: invite.id,
    code: invite.code,
    note: invite.note,
    uses: invite.uses,
    maxUses: invite.max_uses,
    remaining,
    expiresAt: invite.expires_at,
    revokedAt: invite.revoked_at,
    createdAt: invite.created_at,
    valid: state.valid,
    reason: state.reason,
    link: `${publicBaseUrl(req)}/register/${encodeURIComponent(invite.code)}`,
  };
}

export const inviteAdminRouter = Router();
inviteAdminRouter.use(requireAdmin);

inviteAdminRouter.get('/', (req, res) => {
  const rows = db.prepare('SELECT * FROM invites ORDER BY created_at DESC LIMIT 200').all();
  res.json({
    invites: rows.map((row) => serializeInvite(req, row)),
    enabled: getSetting('invites_enabled') !== '0',
    lockdown: getSetting('lockdown') === '1',
  });
});

inviteAdminRouter.post('/', (req, res) => {
  if (getSetting('lockdown') === '1') {
    res.status(423).json({ error: 'lockdown is active' });
    return;
  }
  if (getSetting('invites_enabled') === '0') {
    res.status(400).json({ error: 'enable invite-based registration in site settings first' });
    return;
  }
  const maxUses = Math.max(0, Math.min(10000, Number(req.body?.maxUses) || 1));
  const expiresInHours = Math.max(1, Math.min(24 * 365, Number(req.body?.expiresInHours) || 168));
  const note = String(req.body?.note || '').trim().slice(0, 160);
  const code = `${randomToken('inv').slice(0, 28)}`;
  const id = randomId(10);
  const expiresAt = new Date(Date.now() + expiresInHours * 3_600_000).toISOString();
  db.prepare(
    `INSERT INTO invites (id, code, created_by, max_uses, uses, expires_at, note, created_at)
     VALUES (?, ?, ?, ?, 0, ?, ?, ?)`,
  ).run(id, code, req.user.id, maxUses, expiresAt, note || null, nowIso());
  const invite = db.prepare('SELECT * FROM invites WHERE id = ?').get(id);
  inviteLog.info('invite created', { actorId: req.user.id, inviteId: id, maxUses, expiresAt });
  res.status(201).json({ invite: serializeInvite(req, invite) });
});

inviteAdminRouter.delete('/:id', (req, res) => {
  const invite = db.prepare('SELECT * FROM invites WHERE id = ?').get(req.params.id);
  if (!invite) {
    res.status(404).json({ error: 'invite not found' });
    return;
  }
  db.prepare('UPDATE invites SET revoked_at = ? WHERE id = ?').run(nowIso(), invite.id);
  inviteLog.info('invite revoked', { actorId: req.user.id, inviteId: invite.id });
  res.json({ ok: true });
});

export const invitePublicRouter = Router();

invitePublicRouter.get('/:code', (req, res) => {
  const invite = db.prepare('SELECT * FROM invites WHERE code = ?').get(normalizeCode(req.params.code));
  if (!invite) {
    res.status(404).json({ valid: false, error: 'Invite not found' });
    return;
  }
  const state = inviteState(invite);
  res.json({
    valid: state.valid,
    reason: state.reason,
    siteName: getSettings().site_name,
    expiresAt: invite.expires_at,
    remaining: invite.max_uses > 0 ? Math.max(0, invite.max_uses - invite.uses) : null,
  });
});

invitePublicRouter.post('/:code/register', async (req, res) => {
  const ip = String(req.ip || req.socket?.remoteAddress || '');
  if (!rateLimitAllowed('invite-register', ip, 30)) {
    inviteLog.warn('invite registration rate limited', { ip });
    res.status(429).json({ error: 'too many attempts, try again later' });
    return;
  }
  recordRateLimit('invite-register', ip);
  const code = normalizeCode(req.params.code);
  const invite = db.prepare('SELECT * FROM invites WHERE code = ?').get(code);
  if (!invite) {
    res.status(404).json({ error: 'Invite not found' });
    return;
  }
  const state = inviteState(invite);
  if (!state.valid) {
    res.status(403).json({ error: state.reason });
    return;
  }
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');
  const displayName = String(req.body?.displayName || '').trim().slice(0, 64);
  const email = String(req.body?.email || '').trim().slice(0, 160);
  if (!/^[a-zA-Z0-9._-]{3,32}$/.test(username)) {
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
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    res.status(400).json({ error: 'email address is invalid' });
    return;
  }
  const clash = db.prepare('SELECT id FROM users WHERE lower(username) = lower(?)').get(username);
  if (clash) {
    res.status(409).json({ error: 'username is already in use' });
    return;
  }
  const settings = getSettings();
  const passwordHash = await hashPasswordAsync(password);
  const userId = `usr_${crypto.randomBytes(9).toString('base64url')}`;
  const now = nowIso();
  db.exec('BEGIN IMMEDIATE');
  try {
    const maxUsers = Number(getSettings().max_users || 0);
    const totalUsers = Number(db.prepare('SELECT COUNT(*) AS count FROM users').get().count || 0);
    if (maxUsers > 0 && totalUsers >= maxUsers) {
      db.exec('ROLLBACK');
      res.status(409).json({ error: 'this instance has reached its account limit' });
      return;
    }
    const consumed = db
      .prepare(
        `UPDATE invites SET uses = uses + 1 WHERE id = ?
         AND revoked_at IS NULL
         AND (expires_at IS NULL OR expires_at > ?)
         AND (max_uses = 0 OR uses < max_uses)`,
      )
      .run(invite.id, now);
    if (!Number(consumed.changes)) {
      db.exec('ROLLBACK');
      res.status(409).json({ error: 'invite was just used up, ask for a new one' });
      return;
    }
    db.prepare(
      `INSERT INTO users (
        id, username, password_hash, role, status, email, display_name,
        quota_bytes, max_upload_bytes, file_limit, must_change_password,
        created_by, created_at, updated_at
      ) VALUES (?, ?, ?, 'user', 'active', ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
    ).run(
      userId,
      username,
      passwordHash,
      email || null,
      displayName || null,
      Number(settings.default_quota_bytes || config.storageQuotaBytes),
      Number(settings.default_max_upload_bytes || config.maxUploadBytes),
      Number(settings.default_file_limit || config.defaultFileLimit),
      invite.created_by,
      now,
      now,
    );
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Ignore rollback errors.
    }
    inviteLog.error('invite registration failed', { error: error.message });
    res.status(500).json({ error: 'could not create account' });
    return;
  }
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  req.user = user;
  req.auditUser = user;
  sessionCookie(
    res,
    createSession(user.id, req.headers['user-agent'], req.ip || ''),
    req,
  );
  inviteLog.info('invite registration completed', {
    inviteId: invite.id,
    userId,
    username,
    ip: req.ip,
  });
  res.status(201).json({ user: publicUser(user) });
});
