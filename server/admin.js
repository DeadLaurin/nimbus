import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import { config } from './config.js';
import { validateUpdateRefs } from './updater.js';
import {
  adminUserRow,
  db,
  getSetting,
  getSettings,
  getUserUsage,
  nowIso,
  publicUser,
  setSettings,
} from './db.js';
import { requireAdmin } from './auth.js';
import { recordAudit } from './audit.js';
import { hashPassword } from './security.js';
import { logger } from './logger.js';
import { deleteFileRecord } from './uploads.js';
import { serializeFile } from './utils.js';
import {
  activeIpBans,
  invalidateIpBanCache,
  ipMatchesTarget,
  isLoopbackIp,
  normalizeIp,
  parseBanTarget,
} from './ipbans.js';

const adminLog = logger.child('admin');

export const adminRouter = Router();
adminRouter.use(requireAdmin);

function numberOr(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : fallback;
}

function validateUsername(value) {
  return /^[a-zA-Z0-9._-]{3,32}$/.test(String(value || ''));
}

function emailValid(value) {
  return !value || /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(value));
}

function activeAdminCount() {
  return Number(
    db
      .prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'admin' AND status = 'active'")
      .get().count || 0,
  );
}

function isLastAdmin(user) {
  return user.role === 'admin' && user.status === 'active' && activeAdminCount() <= 1;
}

function parsePage(query) {
  return {
    page: Math.max(1, numberOr(query.page, 1)),
    limit: Math.min(100, Math.max(1, numberOr(query.limit, 25))),
  };
}

function adminUserWithCounts(user) {
  return adminUserRow(user);
}

adminRouter.get('/overview', (_req, res) => {
  const users = db
    .prepare(
      `SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active,
        SUM(CASE WHEN status = 'locked' THEN 1 ELSE 0 END) AS locked,
        SUM(CASE WHEN role = 'admin' THEN 1 ELSE 0 END) AS admins
       FROM users`,
    )
    .get();
  const fileTotals = db
    .prepare(
      `SELECT COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes, COALESCE(SUM(views), 0) AS views
       FROM files WHERE expires_at IS NULL OR expires_at > ?`,
    )
    .get(nowIso());
  const openReports = Number(
    db.prepare("SELECT COUNT(*) AS count FROM reports WHERE status IN ('open', 'reviewing')").get()
      .count || 0,
  );
  const quarantined = Number(
    db.prepare('SELECT COUNT(*) AS count FROM files WHERE quarantined = 1').get().count || 0,
  );
  const ipBans = activeIpBans().length;
  const recentUsers = db
    .prepare('SELECT * FROM users ORDER BY created_at DESC LIMIT 5')
    .all()
    .map(adminUserWithCounts);
  const recentFiles = db
    .prepare(
      `SELECT f.*, u.username AS owner_name FROM files f
       LEFT JOIN users u ON u.id = f.user_id
       WHERE f.expires_at IS NULL OR f.expires_at > ?
       ORDER BY f.created_at DESC LIMIT 5`,
    )
    .all(nowIso())
    .map((file) => ({
      ...serializeFile(_req, file),
      owner: file.owner_name,
    }));

  res.json({
    users: {
      total: Number(users.total || 0),
      active: Number(users.active || 0),
      locked: Number(users.locked || 0),
      admins: Number(users.admins || 0),
    },
    files: {
      total: Number(fileTotals.files || 0),
      bytes: Number(fileTotals.bytes || 0),
      views: Number(fileTotals.views || 0),
    },
    reports: { open: openReports },
    quarantine: { count: quarantined },
    ipBans: { active: ipBans },
    recentUsers,
    recentFiles,
    version: config.version,
    caddy: { enabled: getSetting('caddy_enabled') === '1', domain: getSetting('caddy_domain') },
  });
});

adminRouter.get('/users', (req, res) => {
  const { page, limit } = parsePage(req.query);
  const q = String(req.query.q || '').trim();
  const role = String(req.query.role || '');
  const status = String(req.query.status || '');
  const clauses = [];
  const values = [];
  if (q) {
    clauses.push('(lower(username) LIKE ? OR lower(email) LIKE ? OR lower(display_name) LIKE ?)');
    const search = `%${q.toLowerCase()}%`;
    values.push(search, search, search);
  }
  if (role) {
    clauses.push('role = ?');
    values.push(role);
  }
  if (status) {
    clauses.push('status = ?');
    values.push(status);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const total = Number(
    db.prepare(`SELECT COUNT(*) AS count FROM users ${where}`).get(...values).count || 0,
  );
  const rows = db
    .prepare(`SELECT * FROM users ${where} ORDER BY created_at ASC LIMIT ? OFFSET ?`)
    .all(...values, limit, (page - 1) * limit);
  res.json({
    users: rows.map(adminUserWithCounts),
    total,
    page,
    pages: Math.max(1, Math.ceil(total / limit)),
  });
});

adminRouter.get('/users/:id', (req, res) => {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!user) {
    res.status(404).json({ error: 'user not found' });
    return;
  }
  const files = db
    .prepare(
      `SELECT f.*, u.username AS owner_name FROM files f LEFT JOIN users u ON u.id = f.user_id
       WHERE f.user_id = ? ORDER BY f.created_at DESC LIMIT 12`,
    )
    .all(user.id);
  res.json({
    user: adminUserWithCounts(user),
    files: files.map((file) => serializeFile(req, file)),
  });
});

adminRouter.post('/users', (req, res) => {
  const settings = getSettings();
  const count = Number(db.prepare('SELECT COUNT(*) AS count FROM users').get().count || 0);
  const maxUsers = Number(settings.max_users || config.maxUsers);
  if (maxUsers > 0 && count >= maxUsers) {
    res.status(409).json({ error: `account limit reached (${maxUsers})` });
    return;
  }
  const username = String(req.body?.username || '').trim();
  const email = String(req.body?.email || '').trim();
  const displayName = String(req.body?.displayName || '').trim().slice(0, 64);
  const role = req.body?.role === 'admin' ? 'admin' : 'user';
  const status = ['active', 'locked', 'disabled'].includes(req.body?.status)
    ? req.body.status
    : 'active';
  const generated = !req.body?.password;
  const password = String(req.body?.password || crypto.randomBytes(9).toString('base64url'));
  if (!validateUsername(username)) {
    res.status(400).json({ error: 'username must be 3-32 characters using letters, numbers, dots, dashes, or underscores' });
    return;
  }
  if (password.length < 8) {
    res.status(400).json({ error: 'password must be at least 8 characters' });
    return;
  }
  if (!emailValid(email)) {
    res.status(400).json({ error: 'email address is invalid' });
    return;
  }
  const existing = db.prepare('SELECT id FROM users WHERE lower(username) = lower(?)').get(username);
  if (existing) {
    res.status(409).json({ error: 'username is already in use' });
    return;
  }
  const id = `usr_${crypto.randomBytes(9).toString('base64url')}`;
  const now = nowIso();
  db.prepare(
    `INSERT INTO users (
      id, username, password_hash, role, status, email, display_name,
      quota_bytes, max_upload_bytes, file_limit, must_change_password,
      locked_reason, created_by, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
  ).run(
    id,
    username,
    hashPassword(password),
    role,
    status,
    email || null,
    displayName || null,
    numberOr(req.body?.quotaBytes, Number(settings.default_quota_bytes || config.storageQuotaBytes)),
    numberOr(req.body?.maxUploadBytes, Number(settings.default_max_upload_bytes || config.maxUploadBytes)),
    numberOr(req.body?.fileLimit, Number(settings.default_file_limit || config.defaultFileLimit)),
    generated || req.body?.mustChangePassword ? 1 : 0,
    req.user.id,
    now,
    now,
  );
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  adminLog.info('user created', {
    actorId: req.user.id,
    userId: id,
    username,
    role,
    generatedPassword: generated,
  });
  res.status(201).json({
    user: adminUserWithCounts(user),
    initialPassword: generated ? password : undefined,
  });
});

adminRouter.patch('/users/:id', (req, res) => {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!user) {
    res.status(404).json({ error: 'user not found' });
    return;
  }
  if (user.id === req.user.id) {
    if (req.body?.status && req.body.status !== 'active') {
      res.status(400).json({ error: 'you cannot lock or disable your own account' });
      return;
    }
    if (req.body?.role && req.body.role !== 'admin') {
      res.status(400).json({ error: 'you cannot remove your own administrator role' });
      return;
    }
  }
  const patch = {};
  if ('displayName' in (req.body || {})) patch.display_name = String(req.body.displayName || '').slice(0, 64);
  if ('email' in (req.body || {})) {
    if (!emailValid(req.body.email)) {
      res.status(400).json({ error: 'email address is invalid' });
      return;
    }
    patch.email = String(req.body.email || '').slice(0, 160) || null;
  }
  if ('role' in (req.body || {})) {
    if (!['admin', 'user'].includes(req.body.role)) {
      res.status(400).json({ error: 'invalid role' });
      return;
    }
    patch.role = req.body.role;
  }
  if ('status' in (req.body || {})) {
    if (!['active', 'locked', 'disabled'].includes(req.body.status)) {
      res.status(400).json({ error: 'invalid status' });
      return;
    }
    patch.status = req.body.status;
  }
  if ('lockedReason' in (req.body || {})) {
    patch.locked_reason = String(req.body.lockedReason || '').slice(0, 240) || null;
  }
  if ('quotaBytes' in (req.body || {})) patch.quota_bytes = numberOr(req.body.quotaBytes, user.quota_bytes);
  if ('maxUploadBytes' in (req.body || {})) patch.max_upload_bytes = numberOr(req.body.maxUploadBytes, user.max_upload_bytes);
  if ('fileLimit' in (req.body || {})) patch.file_limit = numberOr(req.body.fileLimit, user.file_limit);
  if ('mustChangePassword' in (req.body || {})) patch.must_change_password = req.body.mustChangePassword ? 1 : 0;

  const removesAdmin =
    user.role === 'admin' &&
    user.status === 'active' &&
    ((patch.role && patch.role !== 'admin') || (patch.status && patch.status !== 'active'));
  if (removesAdmin && isLastAdmin(user)) {
    res.status(409).json({ error: 'at least one active administrator is required' });
    return;
  }
  if (patch.status && patch.status !== 'active') {
    patch.locked_at = nowIso();
    patch.locked_reason = patch.locked_reason || req.body?.lockedReason || null;
    deleteUserSecurityState(user.id);
  } else if (patch.status === 'active') {
    patch.locked_at = null;
    patch.locked_reason = null;
  }
  patch.updated_at = nowIso();

  const columns = Object.keys(patch);
  if (!columns.length) {
    res.json({ user: adminUserWithCounts(user) });
    return;
  }
  const assignments = columns.map((column) => `${column} = ?`).join(', ');
  db.prepare(`UPDATE users SET ${assignments} WHERE id = ?`).run(
    ...columns.map((column) => patch[column]),
    user.id,
  );
  const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
  adminLog.info('user updated', {
    actorId: req.user.id,
    userId: user.id,
    fields: columns,
  });
  res.json({ user: adminUserWithCounts(updated) });
});

function deleteUserSecurityState(userId) {
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
  db.prepare('DELETE FROM login_challenges WHERE user_id = ?').run(userId);
  db.prepare('DELETE FROM webauthn_challenges WHERE user_id = ?').run(userId);
  db.prepare('DELETE FROM api_tokens WHERE user_id = ?').run(userId);
  db.prepare('DELETE FROM passkeys WHERE user_id = ?').run(userId);
}

adminRouter.post('/users/:id/password', (req, res) => {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!user) {
    res.status(404).json({ error: 'user not found' });
    return;
  }
  const generated = !req.body?.password;
  const password = String(req.body?.password || crypto.randomBytes(9).toString('base64url'));
  if (password.length < 8) {
    res.status(400).json({ error: 'password must be at least 8 characters' });
    return;
  }
  db.prepare(
    'UPDATE users SET password_hash = ?, must_change_password = 1, updated_at = ? WHERE id = ?',
  ).run(hashPassword(password), nowIso(), user.id);
  deleteUserSecurityState(user.id);
  adminLog.info('password reset by administrator', { actorId: req.user.id, userId: user.id });
  res.json({ ok: true, password: generated ? password : undefined });
});

adminRouter.post('/users/:id/security/reset', (req, res) => {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!user) {
    res.status(404).json({ error: 'user not found' });
    return;
  }
  if (user.id === req.user.id) {
    res.status(400).json({ error: 'manage your own security in account settings' });
    return;
  }
  db.prepare(
    'UPDATE users SET two_factor_enabled = 0, two_factor_secret = NULL, updated_at = ? WHERE id = ?',
  ).run(nowIso(), user.id);
  db.prepare('DELETE FROM recovery_codes WHERE user_id = ?').run(user.id);
  db.prepare('DELETE FROM passkeys WHERE user_id = ?').run(user.id);
  deleteUserSecurityState(user.id);
  adminLog.info('security factors reset by administrator', {
    actorId: req.user.id,
    userId: user.id,
  });
  res.json({ ok: true });
});

adminRouter.delete('/users/:id', async (req, res, next) => {
  try {
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
    if (!user) {
      res.status(404).json({ error: 'user not found' });
      return;
    }
    if (user.id === req.user.id) {
      res.status(400).json({ error: 'you cannot delete your own account' });
      return;
    }
    if (isLastAdmin(user)) {
      res.status(409).json({ error: 'at least one active administrator is required' });
      return;
    }
    if (String(req.body?.confirmUsername || '') !== user.username) {
      res.status(400).json({ error: 'confirmUsername must match the account username' });
      return;
    }
    const files = db.prepare('SELECT * FROM files WHERE user_id = ?').all(user.id);
    for (const file of files) {
      try {
        await deleteFileRecord(file);
      } catch (error) {
        adminLog.warn('could not remove user file during account deletion', {
          userId: user.id,
          fileId: file.id,
          error: error.message,
        });
      }
    }
    if (user.avatar) {
      fs.rmSync(path.join(config.dataDir, 'avatars', path.basename(user.avatar)), { force: true });
    }
    db.prepare('DELETE FROM users WHERE id = ?').run(user.id);
    adminLog.info('user deleted', {
      actorId: req.user.id,
      userId: user.id,
      username: user.username,
      filesRemoved: files.length,
    });
    res.json({ ok: true, filesRemoved: files.length });
  } catch (error) {
    next(error);
  }
});

// ---- Quarantine ----------------------------------------------------------

function quarantineRow(req, row) {
  return {
    ...serializeFile(req, row),
    ownerName: row.owner_name || null,
    quarantinedAt: row.quarantined_at || null,
    quarantineReason: row.quarantine_reason || null,
  };
}

adminRouter.get('/quarantine', (req, res) => {
  const { page, limit } = parsePage({ ...req.query, limit: req.query.limit || 50 });
  const q = String(req.query.q || '').trim();
  const clauses = ['f.quarantined = 1'];
  const values = [];
  if (q) {
    clauses.push('(f.name LIKE ? OR f.original_name LIKE ? OR u.username LIKE ?)');
    const search = `%${q}%`;
    values.push(search, search, search);
  }
  const where = clauses.join(' AND ');
  const total = Number(
    db
      .prepare(
        `SELECT COUNT(*) AS count FROM files f JOIN users u ON u.id = f.user_id WHERE ${where}`,
      )
      .get(...values).count || 0,
  );
  const rows = db
    .prepare(
      `SELECT f.*, u.username AS owner_name FROM files f
       JOIN users u ON u.id = f.user_id
       WHERE ${where} ORDER BY f.quarantined_at DESC, f.created_at DESC LIMIT ? OFFSET ?`,
    )
    .all(...values, limit, (page - 1) * limit);
  res.json({
    files: rows.map((row) => quarantineRow(req, row)),
    total,
    page,
    pages: Math.max(1, Math.ceil(total / limit)),
    hasMore: page * limit < total,
  });
});

adminRouter.post('/files/:id/quarantine', (req, res) => {
  const file = db
    .prepare(
      `SELECT f.*, u.username AS owner_name FROM files f
       JOIN users u ON u.id = f.user_id WHERE f.id = ?`,
    )
    .get(req.params.id);
  if (!file) {
    res.status(404).json({ error: 'file not found' });
    return;
  }
  const reason = String(req.body?.reason || '').trim().slice(0, 500) || null;
  const quarantinedAt = file.quarantined_at || nowIso();
  db.prepare(
    `UPDATE files SET quarantined = 1, quarantined_at = ?, quarantined_by = ?, quarantine_reason = ?
     WHERE id = ?`,
  ).run(quarantinedAt, req.user.id, reason, file.id);
  const updated = db
    .prepare(
      `SELECT f.*, u.username AS owner_name FROM files f
       JOIN users u ON u.id = f.user_id WHERE f.id = ?`,
    )
    .get(file.id);
  recordAudit({
    userId: req.user.id,
    username: req.user.username,
    action: 'file.quarantine',
    targetType: 'file',
    targetId: file.id,
    ip: req.ip || req.socket?.remoteAddress || null,
    userAgent: req.headers['user-agent'] || null,
    meta: { reason },
  });
  adminLog.info('file quarantined', { actorId: req.user.id, fileId: file.id, reason });
  res.json({ file: quarantineRow(req, updated), reason });
});

adminRouter.delete('/files/:id/quarantine', (req, res) => {
  const file = db
    .prepare(
      `SELECT f.*, u.username AS owner_name FROM files f
       JOIN users u ON u.id = f.user_id WHERE f.id = ?`,
    )
    .get(req.params.id);
  if (!file) {
    res.status(404).json({ error: 'file not found' });
    return;
  }
  db.prepare(
    `UPDATE files SET quarantined = 0, quarantined_at = NULL, quarantined_by = NULL,
       quarantine_reason = NULL WHERE id = ?`,
  ).run(file.id);
  const updated = db
    .prepare(
      `SELECT f.*, u.username AS owner_name FROM files f
       JOIN users u ON u.id = f.user_id WHERE f.id = ?`,
    )
    .get(file.id);
  recordAudit({
    userId: req.user.id,
    username: req.user.username,
    action: 'file.quarantine_released',
    targetType: 'file',
    targetId: file.id,
    ip: req.ip || req.socket?.remoteAddress || null,
    userAgent: req.headers['user-agent'] || null,
  });
  adminLog.info('file released from quarantine', { actorId: req.user.id, fileId: file.id });
  res.json({ file: quarantineRow(req, updated) });
});

// ---- IP bans -------------------------------------------------------------

function serializeIpBan(row) {
  const active =
    !row.revoked_at && (!row.expires_at || new Date(row.expires_at).getTime() > Date.now());
  return {
    id: row.id,
    target: row.target,
    reason: row.reason || null,
    createdBy: row.created_by
      ? { id: row.created_by, username: row.created_by_name || null }
      : null,
    createdAt: row.created_at,
    expiresAt: row.expires_at || null,
    revokedAt: row.revoked_at || null,
    active,
  };
}

adminRouter.get('/ip-bans', (req, res) => {
  const includeRevoked = String(req.query.includeRevoked || '') === '1';
  const where = includeRevoked ? '' : 'WHERE b.revoked_at IS NULL';
  const rows = db
    .prepare(
      `SELECT b.*, u.username AS created_by_name FROM ip_bans b
       LEFT JOIN users u ON u.id = b.created_by
       ${where} ORDER BY b.created_at DESC LIMIT 500`,
    )
    .all();
  res.json({
    bans: rows.map(serializeIpBan),
    active: activeIpBans().length,
  });
});

adminRouter.post('/ip-bans', (req, res) => {
  const target = parseBanTarget(req.body?.target ?? req.body?.ip);
  if (!target) {
    res.status(400).json({ error: 'enter a valid IPv4, IPv6, or CIDR address' });
    return;
  }
  if (isLoopbackIp(target.ip)) {
    res.status(400).json({ error: 'loopback addresses cannot be banned' });
    return;
  }
  const requestIp = normalizeIp(req.ip || req.socket?.remoteAddress || '');
  if (requestIp && ipMatchesTarget(requestIp, target.target)) {
    res.status(400).json({ error: 'you cannot ban the IP address you are currently using' });
    return;
  }
  const reason = String(req.body?.reason || '').trim().slice(0, 300) || null;
  let expiresAt = null;
  if (req.body?.expiresAt != null && req.body.expiresAt !== '') {
    const date = new Date(String(req.body.expiresAt));
    if (Number.isNaN(date.getTime())) {
      res.status(400).json({ error: 'expiresAt must be a valid date' });
      return;
    }
    if (date.getTime() <= Date.now()) {
      res.status(400).json({ error: 'expiresAt must be in the future' });
      return;
    }
    expiresAt = date.toISOString();
  } else if (req.body?.expiresInHours != null && req.body.expiresInHours !== '') {
    const hours = Number(req.body.expiresInHours);
    if (!Number.isFinite(hours) || hours < 0) {
      res.status(400).json({ error: 'expiresInHours must be zero or a positive number' });
      return;
    }
    if (hours > 0) expiresAt = new Date(Date.now() + hours * 3_600_000).toISOString();
  }

  const existing = db
    .prepare('SELECT * FROM ip_bans WHERE target = ? AND revoked_at IS NULL')
    .get(target.target);
  const id = existing?.id || crypto.randomBytes(9).toString('base64url');
  if (existing) {
    db.prepare(
      `UPDATE ip_bans SET reason = ?, expires_at = ?, created_by = ?, created_at = ?
       WHERE id = ?`,
    ).run(reason, expiresAt, req.user.id, nowIso(), id);
  } else {
    db.prepare(
      `INSERT INTO ip_bans (id, target, reason, created_by, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(id, target.target, reason, req.user.id, nowIso(), expiresAt);
  }
  invalidateIpBanCache();
  const row = db
    .prepare(
      `SELECT b.*, u.username AS created_by_name FROM ip_bans b
       LEFT JOIN users u ON u.id = b.created_by WHERE b.id = ?`,
    )
    .get(id);
  recordAudit({
    userId: req.user.id,
    username: req.user.username,
    action: 'ip.ban',
    targetType: 'ip',
    targetId: target.target,
    ip: req.ip || req.socket?.remoteAddress || null,
    userAgent: req.headers['user-agent'] || null,
    meta: { reason, expiresAt },
  });
  adminLog.info('IP banned', {
    actorId: req.user.id,
    target: target.target,
    expiresAt,
  });
  res.status(existing ? 200 : 201).json({ ban: serializeIpBan(row) });
});

adminRouter.delete('/ip-bans/:id', (req, res) => {
  const row = db.prepare('SELECT * FROM ip_bans WHERE id = ?').get(req.params.id);
  if (!row || row.revoked_at) {
    res.status(404).json({ error: 'IP ban not found' });
    return;
  }
  db.prepare('UPDATE ip_bans SET revoked_at = ?, revoked_by = ? WHERE id = ?').run(
    nowIso(),
    req.user.id,
    row.id,
  );
  invalidateIpBanCache();
  recordAudit({
    userId: req.user.id,
    username: req.user.username,
    action: 'ip.ban_revoked',
    targetType: 'ip',
    targetId: row.target,
    ip: req.ip || req.socket?.remoteAddress || null,
    userAgent: req.headers['user-agent'] || null,
  });
  adminLog.info('IP ban revoked', { actorId: req.user.id, target: row.target });
  res.json({ ok: true });
});

// ---- Reports -------------------------------------------------------------

adminRouter.get('/reports', (req, res) => {
  const { page, limit } = parsePage({ ...req.query, limit: req.query.limit || 50 });
  const status = String(req.query.status || '');
  const where = status ? 'WHERE r.status = ?' : '';
  const values = status ? [status] : [];
  const total = Number(
    db.prepare(`SELECT COUNT(*) AS count FROM reports r ${where}`).get(...values).count || 0,
  );
  const rows = db
    .prepare(
      `SELECT r.*, reporter.username AS reporter_name, reviewer.username AS reviewer_name,
        f.name AS file_name, f.original_name AS file_original_name, f.mime AS file_mime,
        f.size AS file_size, f.user_id AS file_owner_id,
        sl.code AS short_code, sl.url AS short_target
       FROM reports r
       LEFT JOIN users reporter ON reporter.id = r.reporter_id
       LEFT JOIN users reviewer ON reviewer.id = r.reviewed_by
       LEFT JOIN files f ON f.id = r.file_id
       LEFT JOIN short_links sl ON sl.id = r.short_link_id
       ${where}
       ORDER BY CASE r.status WHEN 'open' THEN 0 WHEN 'reviewing' THEN 1 ELSE 2 END,
                r.created_at DESC LIMIT ? OFFSET ?`,
    )
    .all(...values, limit, (page - 1) * limit);
  res.json({
    reports: rows.map(serializeAdminReport),
    total,
    page,
    pages: Math.max(1, Math.ceil(total / limit)),
  });
});

function serializeAdminReport(row) {
  return {
    id: row.id,
    reporter: { id: row.reporter_id, username: row.reporter_name },
    file: row.file_id
      ? {
          id: row.file_id,
          name: row.file_name,
          originalName: row.file_original_name,
          mime: row.file_mime,
          size: row.file_size,
          ownerId: row.file_owner_id,
        }
      : null,
    shortLink: row.short_link_id
      ? { id: row.short_link_id, code: row.short_code, url: row.short_target }
      : null,
    targetUrl: row.target_url,
    reason: row.reason,
    details: row.details,
    status: row.status,
    resolutionNote: row.resolution_note,
    reviewedBy: row.reviewer_name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

adminRouter.patch('/reports/:id', (req, res) => {
  const report = db.prepare('SELECT * FROM reports WHERE id = ?').get(req.params.id);
  if (!report) {
    res.status(404).json({ error: 'report not found' });
    return;
  }
  const status = String(req.body?.status || report.status);
  if (!['open', 'reviewing', 'resolved', 'dismissed'].includes(status)) {
    res.status(400).json({ error: 'invalid report status' });
    return;
  }
  const note = String(req.body?.resolutionNote ?? report.resolution_note ?? '').slice(0, 2000);
  db.prepare(
    'UPDATE reports SET status = ?, resolution_note = ?, reviewed_by = ?, updated_at = ? WHERE id = ?',
  ).run(status, note || null, req.user.id, nowIso(), report.id);
  adminLog.info('report updated', {
    actorId: req.user.id,
    reportId: report.id,
    status,
  });
  res.json({ ok: true });
});

adminRouter.post('/reports/:id/delete-target', async (req, res, next) => {
  try {
    const report = db.prepare('SELECT * FROM reports WHERE id = ?').get(req.params.id);
    if (!report) {
      res.status(404).json({ error: 'report not found' });
      return;
    }
    let deleted = null;
    if (report.file_id) {
      const file = db.prepare('SELECT * FROM files WHERE id = ?').get(report.file_id);
      if (file) {
        deleted = file.original_name || file.name;
        await deleteFileRecord(file);
      }
    } else if (report.short_link_id) {
      const link = db.prepare('SELECT * FROM short_links WHERE id = ?').get(report.short_link_id);
      if (link) {
        deleted = `/s/${link.code}`;
        db.prepare('DELETE FROM short_links WHERE id = ?').run(link.id);
      }
    }
    db.prepare(
      "UPDATE reports SET status = 'resolved', resolution_note = ?, reviewed_by = ?, updated_at = ? WHERE id = ?",
    ).run(
      `Target deleted by administrator${deleted ? `: ${deleted}` : ''}`,
      req.user.id,
      nowIso(),
      report.id,
    );
    adminLog.info('report target deleted', {
      actorId: req.user.id,
      reportId: report.id,
      deleted,
    });
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

// ---- Settings ------------------------------------------------------------

adminRouter.get('/settings', (req, res) => {
  const settings = getSettings();
  res.json({
    settings,
    version: config.version,
    environment: {
      publicUrl: config.publicUrl,
      dataDir: config.dataDir,
      maxUploadBytes: config.maxUploadBytes,
      storageQuotaBytes: config.storageQuotaBytes,
      publicUploads: config.publicUploads,
      secureCookies: config.secureCookies,
      gitRemote: config.gitRemote,
      gitBranch: config.gitBranch,
      restartCommandConfigured: Boolean(config.updateRestartCommand),
      githubTokenConfigured: Boolean(config.githubToken),
    },
  });
});

adminRouter.patch('/settings', (req, res) => {
  const current = getSettings();
  const changes = {};
  const assignString = (key, max = 200) => {
    if (key in (req.body || {})) changes[key] = String(req.body[key] || '').slice(0, max);
  };
  const assignNumber = (key, min = 0) => {
    if (key in (req.body || {})) {
      const value = Number(req.body[key]);
      if (!Number.isFinite(value) || value < min) {
        throw new Error(`${key} must be a number greater than or equal to ${min}`);
      }
      changes[key] = String(Math.floor(value));
    }
  };
  const assignBool = (key) => {
    if (key in (req.body || {})) changes[key] = req.body[key] ? '1' : '0';
  };
  try {
    assignString('site_name', 64);
    assignString('site_url', 300);
    assignString('update_branch', 80);
    assignString('update_remote', 80);
    if (changes.update_remote || changes.update_branch) {
      try {
        validateUpdateRefs(
          changes.update_remote || getSetting('update_remote', 'origin'),
          changes.update_branch || getSetting('update_branch', 'main'),
        );
      } catch (error) {
        res.status(400).json({ error: error.message });
        return;
      }
    }
    assignNumber('max_users', 0);
    assignNumber('default_quota_bytes', 0);
    assignNumber('default_max_upload_bytes', 0);
    assignNumber('default_file_limit', 0);
    assignNumber('backups_interval_hours', 1);
    assignNumber('backups_retention', 1);
    assignBool('updates_enabled');
    assignBool('auto_update');
    assignBool('backups_enabled');
    assignBool('public_uploads');
    assignBool('lockdown');
    assignBool('invites_enabled');
    assignBool('preview_pages');
    assignNumber('chunk_size_bytes', 262144);
    if ('chunk_size_bytes' in changes) {
      changes.chunk_size_bytes = String(Math.min(64 * 1024 * 1024, Math.max(262144, Number(changes.chunk_size_bytes) || config.chunkSize)));
    }
    assignNumber('public_quota_bytes', 0);
    assignNumber('public_max_upload_bytes', 0);
    assignNumber('public_file_limit', 0);
    assignBool('folder_public_uploads');
    assignNumber('folder_public_upload_max_bytes', 0);
    assignNumber('folder_public_upload_max_files', 0);
    assignNumber('folder_public_upload_max_days', 0);
    assignString('blocked_file_types', 1000);
    assignString('caddy_mode', 20);
    assignString('caddy_domain', 253);
    assignString('caddy_email', 160);
    if (changes.site_url && changes.site_url !== '') {
      const url = new URL(changes.site_url);
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error('site_url must be http(s)');
      changes.site_url = url.origin;
    }
    if (changes.max_users !== undefined) {
      const count = Number(db.prepare('SELECT COUNT(*) AS count FROM users').get().count || 0);
      if (Number(changes.max_users) > 0 && Number(changes.max_users) < count) {
        res.status(400).json({ error: `max_users cannot be less than the current user count (${count})` });
        return;
      }
    }
    if (changes.lockdown === '1') {
      changes.public_uploads = '0';
      changes.folder_public_uploads = '0';
    }
    if (changes.caddy_mode && !['none', 'external', 'managed'].includes(changes.caddy_mode)) {
      throw new Error('caddy_mode must be none, external, or managed');
    }
    if (changes.caddy_mode === 'managed' && !(changes.caddy_domain || current.caddy_domain)) {
      throw new Error('caddy_domain is required for managed Caddy');
    }
    setSettings(changes);
  } catch (error) {
    res.status(400).json({ error: error.message });
    return;
  }
  adminLog.info('site settings changed', { actorId: req.user.id, fields: Object.keys(changes) });
  const settings = getSettings();
  if (
    ('caddy_mode' in changes || 'caddy_domain' in changes || 'caddy_email' in changes) &&
    settings.caddy_mode === 'managed'
  ) {
    import('./caddy.js')
      .then(({ applyCaddyConfig }) =>
        applyCaddyConfig({ domain: settings.caddy_domain, email: settings.caddy_email, enabled: true }),
      )
      .catch((error) => adminLog.warn('caddy reload after settings change failed', { error: error.message }));
  }
  res.json({ settings });
});

// ---- Audit trail ---------------------------------------------------------

// Malformed audit metadata must never fail the whole audit listing.
function parseAuditMeta(raw) {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return { raw: String(raw).slice(0, 2000) };
  }
}

adminRouter.get('/audit', (req, res) => {
  const { page, limit } = parsePage({ ...req.query, limit: req.query.limit || 50 });
  const q = String(req.query.q || '').trim();
  const username = String(req.query.username || '').trim();
  const action = String(req.query.action || '').trim();
  const clauses = [];
  const values = [];
  if (q) {
    clauses.push('(lower(action) LIKE ? OR lower(path) LIKE ? OR lower(meta) LIKE ? OR lower(username) LIKE ?)');
    const search = `%${q.toLowerCase()}%`;
    values.push(search, search, search, search);
  }
  if (username) {
    clauses.push('lower(username) = lower(?)');
    values.push(username);
  }
  if (action) {
    clauses.push('action = ?');
    values.push(action);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const total = Number(
    db.prepare(`SELECT COUNT(*) AS count FROM audit_log ${where}`).get(...values).count || 0,
  );
  const rows = db
    .prepare(`SELECT * FROM audit_log ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`)
    .all(...values, limit, (page - 1) * limit);
  res.json({
    entries: rows.map((row) => ({
      id: row.id,
      userId: row.user_id,
      username: row.username,
      action: row.action,
      method: row.method,
      path: row.path,
      status: row.status,
      targetType: row.target_type,
      targetId: row.target_id,
      ip: row.ip,
      userAgent: row.user_agent,
      meta: parseAuditMeta(row.meta),
      createdAt: row.created_at,
    })),
    total,
    page,
    pages: Math.max(1, Math.ceil(total / limit)),
  });
});

// ---- Server statistics ----------------------------------------------------

adminRouter.get('/stats', (req, res) => {
  const range = String(req.query.range || '7d');
  const rangeDays = { '7d': 7, '30d': 30, '90d': 90, '365d': 365 }[range] || 7;
  const start = new Date();
  if (range === 'all') {
    const earliest = db
      .prepare(
        `SELECT MIN(created_at) AS value FROM (
          SELECT created_at FROM files UNION ALL SELECT created_at FROM audit_log WHERE action = 'file.view'
        )`,
      )
      .get()?.value;
    if (earliest) {
      start.setTime(new Date(earliest).getTime());
    } else {
      start.setUTCDate(start.getUTCDate() - 6);
    }
  } else {
    start.setUTCDate(start.getUTCDate() - (rangeDays - 1));
  }
  start.setUTCHours(0, 0, 0, 0);
  const startIso = start.toISOString();
  const spanDays = Math.max(1, Math.ceil((Date.now() - start.getTime()) / 86_400_000));
  const bucketDays = Math.max(1, Math.ceil(spanDays / 90));
  const bucketCount = Math.ceil(spanDays / bucketDays);
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const todayIso = today.toISOString();

  const totals = db
    .prepare(
      `SELECT COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes, COALESCE(SUM(views), 0) AS views
       FROM files WHERE expires_at IS NULL OR expires_at > ?`,
    )
    .get(nowIso());
  const users = db
    .prepare(
      `SELECT COUNT(*) AS total,
        SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active,
        SUM(CASE WHEN role = 'admin' THEN 1 ELSE 0 END) AS admins
       FROM users`,
    )
    .get();
  const todayRow = db
    .prepare(
      `SELECT COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes
       FROM files WHERE created_at >= ?`,
    )
    .get(todayIso);
  const bandwidth = db
    .prepare(
      `SELECT COALESCE(SUM(CAST(json_extract(meta, '$.bytes') AS INTEGER)), 0) AS bytes
       FROM audit_log WHERE action = 'file.view'`,
    )
    .get();
  const bandwidth7d = db
    .prepare(
      `SELECT COALESCE(SUM(CAST(json_extract(meta, '$.bytes') AS INTEGER)), 0) AS bytes
       FROM audit_log WHERE action = 'file.view' AND created_at >= ?`,
    )
    .get(startIso);

  const fileRows = db
    .prepare(
      `SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes
       FROM files WHERE created_at >= ? GROUP BY day`,
    )
    .all(startIso);
  const viewRows = db
    .prepare(
      `SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS views,
        COALESCE(SUM(CAST(json_extract(meta, '$.bytes') AS INTEGER)), 0) AS bandwidth
       FROM audit_log WHERE action = 'file.view' AND created_at >= ? GROUP BY day`,
    )
    .all(startIso);
  const filesByDay = new Map(fileRows.map((row) => [row.day, row]));
  const viewsByDay = new Map(viewRows.map((row) => [row.day, row]));
  const series = [];
  for (let index = 0; index < bucketCount; index += 1) {
    const bucketStart = new Date(start.getTime() + index * bucketDays * 86_400_000);
    const bucketEnd = new Date(start.getTime() + (index + 1) * bucketDays * 86_400_000);
    let count = 0;
    let bytes = 0;
    let views = 0;
    let bandwidth = 0;
    for (let day = new Date(bucketStart); day < bucketEnd; day.setUTCDate(day.getUTCDate() + 1)) {
      const key = day.toISOString().slice(0, 10);
      count += Number(filesByDay.get(key)?.count || 0);
      bytes += Number(filesByDay.get(key)?.bytes || 0);
      views += Number(viewsByDay.get(key)?.views || 0);
      bandwidth += Number(viewsByDay.get(key)?.bandwidth || 0);
    }
    series.push({
      day: bucketStart.toISOString().slice(0, 10),
      label: bucketDays > 1
        ? bucketStart.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
        : bucketStart.toLocaleDateString('en-US', { weekday: 'short' }),
      count,
      bytes,
      views,
      bandwidth,
    });
  }

  const perUser = db
    .prepare(
      `SELECT u.id, u.username, u.display_name, u.role, u.status, u.quota_bytes,
        u.avatar, u.avatar_updated_at,
        COUNT(f.id) AS files, COALESCE(SUM(f.size), 0) AS bytes, COALESCE(SUM(f.views), 0) AS views
       FROM users u
       LEFT JOIN files f ON f.user_id = u.id AND (f.expires_at IS NULL OR f.expires_at > ?)
       GROUP BY u.id ORDER BY views DESC, bytes DESC`,
    )
    .all(nowIso());
  const bandwidthByUser = new Map(
    db
      .prepare(
        `SELECT f.user_id AS owner_id,
          COALESCE(SUM(CAST(json_extract(a.meta, '$.bytes') AS INTEGER)), 0) AS bandwidth
         FROM audit_log a JOIN files f ON f.id = a.target_id
         WHERE a.action = 'file.view' GROUP BY f.user_id`,
      )
      .all()
      .map((row) => [row.owner_id, Number(row.bandwidth || 0)]),
  );
  const topFiles = db
    .prepare(
      `SELECT f.id, f.name, f.original_name, f.mime, f.ext, f.size, f.views, f.user_id, u.username AS owner_name
       FROM files f JOIN users u ON u.id = f.user_id
       WHERE f.expires_at IS NULL OR f.expires_at > ?
       ORDER BY f.views DESC, f.size DESC LIMIT 10`,
    )
    .all(nowIso());

  res.json({
    totals: {
      users: Number(users.total || 0),
      activeUsers: Number(users.active || 0),
      admins: Number(users.admins || 0),
      files: Number(totals.files || 0),
      bytes: Number(totals.bytes || 0),
      views: Number(totals.views || 0),
      todayFiles: Number(todayRow.files || 0),
      todayBytes: Number(todayRow.bytes || 0),
      bandwidthBytes: Number(bandwidth.bytes || 0),
      bandwidth7d: Number(bandwidth7d.bytes || 0),
      range,
      rangeDays: spanDays,
      bucketDays,
    },
    series,
    users: perUser.map((row) => ({
      id: row.id,
      username: row.username,
      displayName: row.display_name,
      role: row.role,
      status: row.status,
      quotaBytes: Number(row.quota_bytes || 0),
      files: Number(row.files || 0),
      bytes: Number(row.bytes || 0),
      views: Number(row.views || 0),
      bandwidth: bandwidthByUser.get(row.id) || 0,
      avatarUrl: row.avatar
        ? `/api/avatars/${encodeURIComponent(row.id)}?v=${encodeURIComponent(row.avatar_updated_at || '1')}`
        : null,
    })),
    topFiles: topFiles.map((row) => ({
      id: row.id,
      name: row.name,
      originalName: row.original_name,
      mime: row.mime,
      ext: row.ext,
      size: Number(row.size || 0),
      views: Number(row.views || 0),
      ownerId: row.user_id,
      ownerName: row.owner_name,
    })),
  });
});

// ---- Logs ----------------------------------------------------------------

adminRouter.get('/logs', (req, res) => {
  res.json({
    entries: logger.recent({
      limit: req.query.limit,
      level: req.query.level,
      q: req.query.q,
    }),
    logsDirectory: config.logsDir,
  });
});

adminRouter.get('/logs/download', (req, res) => {
  const date = String(req.query.date || new Date().toISOString().slice(0, 10));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    res.status(400).json({ error: 'invalid date' });
    return;
  }
  const file = `${config.logsDir}/nimbus-${date}.log`;
  if (!fs.existsSync(file)) {
    res.status(404).json({ error: 'no log file for that date' });
    return;
  }
  recordAudit({
    userId: req.user.id,
    username: req.user.username,
    action: 'logs.download',
    targetType: 'log',
    targetId: date,
    ip: req.ip,
    userAgent: req.headers['user-agent'] || null,
  });
  res.download(file, `nimbus-${date}.log`, { dotfiles: 'allow' });
});

adminRouter.get('/logs/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();
  res.write(`event: ready\ndata: ${JSON.stringify({ at: nowIso() })}\n\n`);
  const level = String(req.query.level || '');
  const search = String(req.query.q || '').toLowerCase();
  const threshold = ({ debug: 10, info: 20, warn: 30, error: 40 })[level] || 0;
  const listener = (entry) => {
    if (threshold && ({ debug: 10, info: 20, warn: 30, error: 40 })[entry.level] < threshold) return;
    if (
      search &&
      !`${entry.message} ${entry.scope} ${JSON.stringify(entry.meta)}`.toLowerCase().includes(search)
    ) {
      return;
    }
    res.write(`data: ${JSON.stringify(entry)}\n\n`);
  };
  logger.events.on('log', listener);
  const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 20_000);
  heartbeat.unref?.();
  req.on('close', () => {
    clearInterval(heartbeat);
    logger.events.off('log', listener);
  });
});

adminRouter.delete('/logs/memory', (req, res) => {
  logger.clearMemory();
  adminLog.info('in-memory log buffer cleared', { actorId: req.user.id });
  res.json({ ok: true });
});
