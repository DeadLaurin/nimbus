import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { config } from './config.js';
import { randomId } from './security.js';

export const db = new DatabaseSync(path.join(config.dataDir, 'nimbus.db'));

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;
`);

function tableExists(name) {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
  );
}

function columns(table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name));
}

function ensureColumn(table, definition) {
  const name = definition.trim().split(/\s+/)[0];
  if (!columns(table).has(name)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
  }
}

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user',
    status TEXT NOT NULL DEFAULT 'active',
    email TEXT,
    display_name TEXT,
    quota_bytes INTEGER NOT NULL DEFAULT 0,
    max_upload_bytes INTEGER NOT NULL DEFAULT 0,
    file_limit INTEGER NOT NULL DEFAULT 0,
    must_change_password INTEGER NOT NULL DEFAULT 0,
    two_factor_secret TEXT,
    two_factor_enabled INTEGER NOT NULL DEFAULT 0,
    locked_reason TEXT,
    locked_at TEXT,
    created_by TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT,
    last_login_at TEXT
  );

  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    user_agent TEXT,
    ip TEXT
  );

  CREATE TABLE IF NOT EXISTS api_tokens (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    prefix TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_used_at TEXT
  );

  CREATE TABLE IF NOT EXISTS folders (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT 'amber',
    is_public INTEGER NOT NULL DEFAULT 0,
    public_upload_enabled INTEGER NOT NULL DEFAULT 0,
    public_upload_token TEXT,
    public_upload_closes_at TEXT,
    public_upload_max_files INTEGER NOT NULL DEFAULT 0,
    public_upload_created_at TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS files (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL UNIQUE,
    original_name TEXT,
    ext TEXT,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    width INTEGER,
    height INTEGER,
    path TEXT NOT NULL,
    thumbnail TEXT,
    created_at TEXT NOT NULL,
    expires_at TEXT,
    max_views INTEGER NOT NULL DEFAULT 0,
    views INTEGER NOT NULL DEFAULT 0,
    password_hash TEXT,
    protected INTEGER NOT NULL DEFAULT 0,
    removed_gps INTEGER NOT NULL DEFAULT 0,
    upload_ip TEXT,
    upload_user_agent TEXT,
    uploaded_public INTEGER NOT NULL DEFAULT 0,
    quarantined INTEGER NOT NULL DEFAULT 0,
    quarantined_at TEXT,
    quarantined_by TEXT,
    quarantine_reason TEXT,
    folder_drop INTEGER NOT NULL DEFAULT 0,
    folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL
  );

  CREATE TABLE IF NOT EXISTS partial_uploads (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    filename TEXT NOT NULL,
    mime TEXT NOT NULL,
    ext TEXT,
    total INTEGER NOT NULL,
    received INTEGER NOT NULL,
    path TEXT NOT NULL,
    headers TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS short_links (
    id TEXT PRIMARY KEY,
    code TEXT NOT NULL UNIQUE,
    url TEXT NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title TEXT,
    expires_at TEXT,
    max_clicks INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    locked INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT,
    clicks INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS user_preferences (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS passkeys (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    credential_id TEXT NOT NULL UNIQUE,
    public_key TEXT NOT NULL,
    counter INTEGER NOT NULL DEFAULT 0,
    transports TEXT,
    created_at TEXT NOT NULL,
    last_used_at TEXT
  );

  CREATE TABLE IF NOT EXISTS recovery_codes (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    code_hash TEXT NOT NULL,
    used_at TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS login_challenges (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS webauthn_challenges (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    type TEXT NOT NULL,
    challenge TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS invites (
    id TEXT PRIMARY KEY,
    code TEXT NOT NULL UNIQUE,
    created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    max_uses INTEGER NOT NULL DEFAULT 1,
    uses INTEGER NOT NULL DEFAULT 0,
    expires_at TEXT,
    revoked_at TEXT,
    note TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS audit_log (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    username TEXT,
    action TEXT NOT NULL,
    method TEXT,
    path TEXT,
    status INTEGER,
    target_type TEXT,
    target_id TEXT,
    ip TEXT,
    user_agent TEXT,
    meta TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS reports (
    id TEXT PRIMARY KEY,
    reporter_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    file_id TEXT REFERENCES files(id) ON DELETE SET NULL,
    short_link_id TEXT REFERENCES short_links(id) ON DELETE SET NULL,
    target_url TEXT,
    reason TEXT NOT NULL,
    details TEXT,
    status TEXT NOT NULL DEFAULT 'open',
    resolution_note TEXT,
    reviewed_by TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS ip_bans (
    id TEXT PRIMARY KEY,
    target TEXT NOT NULL,
    reason TEXT,
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT,
    revoked_at TEXT,
    revoked_by TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_files_created ON files(created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_files_user ON files(user_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_files_expires ON files(expires_at);
  CREATE INDEX IF NOT EXISTS idx_files_folder ON files(folder_id);
  CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
  CREATE INDEX IF NOT EXISTS idx_short_links_created ON short_links(created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_reports_status ON reports(status, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_reports_reporter ON reports(reporter_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_passkeys_user ON passkeys(user_id);
  CREATE INDEX IF NOT EXISTS idx_invites_code ON invites(code);
  CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_log(user_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_audit_action_created ON audit_log(action, created_at);
  CREATE INDEX IF NOT EXISTS idx_ip_bans_active ON ip_bans(revoked_at, expires_at);
  CREATE INDEX IF NOT EXISTS idx_ip_bans_target ON ip_bans(target);
`);

// Upgrade databases created by the 0.1 prototype.
if (tableExists('short_links')) {
  ensureColumn('short_links', 'title TEXT');
  ensureColumn('short_links', 'expires_at TEXT');
  ensureColumn('short_links', 'max_clicks INTEGER NOT NULL DEFAULT 0');
  ensureColumn('short_links', 'active INTEGER NOT NULL DEFAULT 1');
  ensureColumn('short_links', 'locked INTEGER NOT NULL DEFAULT 0');
  ensureColumn('short_links', 'updated_at TEXT');
}
if (tableExists('folders')) ensureColumn('folders', 'is_public INTEGER NOT NULL DEFAULT 0');
if (tableExists('users')) {
  ensureColumn('users', 'role TEXT NOT NULL DEFAULT \'user\'');
  ensureColumn('users', 'status TEXT NOT NULL DEFAULT \'active\'');
  ensureColumn('users', 'email TEXT');
  ensureColumn('users', 'display_name TEXT');
  ensureColumn('users', 'quota_bytes INTEGER NOT NULL DEFAULT 0');
  ensureColumn('users', 'max_upload_bytes INTEGER NOT NULL DEFAULT 0');
  ensureColumn('users', 'file_limit INTEGER NOT NULL DEFAULT 0');
  ensureColumn('users', 'must_change_password INTEGER NOT NULL DEFAULT 0');
  ensureColumn('users', 'two_factor_secret TEXT');
  ensureColumn('users', 'two_factor_enabled INTEGER NOT NULL DEFAULT 0');
  // Highest TOTP time-step already used, for replay prevention.
  ensureColumn('users', 'totp_last_step INTEGER');
  ensureColumn('users', 'locked_reason TEXT');
  ensureColumn('users', 'locked_at TEXT');
  ensureColumn('users', 'created_by TEXT');
  ensureColumn('users', 'updated_at TEXT');
  ensureColumn('users', 'last_login_at TEXT');
  if (columns('users').has('role')) {
    db.prepare("UPDATE users SET role = 'admin' WHERE role IS NULL OR role = ''").run();
  }
  if (columns('users').has('status')) {
    db.prepare("UPDATE users SET status = 'active' WHERE status IS NULL OR status = ''").run();
  }
}
if (tableExists('sessions')) ensureColumn('sessions', 'ip TEXT');
if (tableExists('short_links')) {
  ensureColumn('short_links', 'title TEXT');
  ensureColumn('short_links', 'expires_at TEXT');
  ensureColumn('short_links', 'max_clicks INTEGER NOT NULL DEFAULT 0');
  ensureColumn('short_links', 'active INTEGER NOT NULL DEFAULT 1');
  ensureColumn('short_links', 'locked INTEGER NOT NULL DEFAULT 0');
  ensureColumn('short_links', 'updated_at TEXT');
}
if (tableExists('folders')) {
  ensureColumn('folders', 'is_public INTEGER NOT NULL DEFAULT 0');
  ensureColumn('folders', 'public_upload_enabled INTEGER NOT NULL DEFAULT 0');
  ensureColumn('folders', 'public_upload_token TEXT');
  ensureColumn('folders', 'public_upload_closes_at TEXT');
  ensureColumn('folders', 'public_upload_max_files INTEGER NOT NULL DEFAULT 0');
  ensureColumn('folders', 'public_upload_created_at TEXT');
  db.exec(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_folders_public_upload_token ON folders(public_upload_token)',
  );
}
if (tableExists('users')) {
  ensureColumn('users', 'avatar TEXT');
  ensureColumn('users', 'avatar_updated_at TEXT');
}
if (tableExists('files')) {
  ensureColumn('files', 'upload_ip TEXT');
  ensureColumn('files', 'upload_user_agent TEXT');
  ensureColumn('files', 'uploaded_public INTEGER NOT NULL DEFAULT 0');
  ensureColumn('files', 'quarantined INTEGER NOT NULL DEFAULT 0');
  ensureColumn('files', 'quarantined_at TEXT');
  ensureColumn('files', 'quarantined_by TEXT');
  ensureColumn('files', 'quarantine_reason TEXT');
  ensureColumn('files', 'folder_drop INTEGER NOT NULL DEFAULT 0');
  // Per-file preview frame (ShareX-style border): off by default.
  ensureColumn('files', 'frame_mode TEXT');
  ensureColumn('files', 'frame_css TEXT');
  ensureColumn('files', 'frame_image TEXT');
  ensureColumn('files', 'frame_slice INTEGER NOT NULL DEFAULT 22');
  ensureColumn('files', 'frame_width INTEGER NOT NULL DEFAULT 18');
  ensureColumn('files', 'page_css TEXT');
  ensureColumn('files', 'page_caption TEXT');
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_files_quarantined ON files(quarantined, quarantined_at DESC)',
  );
  db.exec('CREATE INDEX IF NOT EXISTS idx_files_folder_drop ON files(folder_id, folder_drop)');
}

export function nowIso() {
  return new Date().toISOString();
}

const SETTINGS_DEFAULTS = {
  site_name: 'Nimbus',
  site_url: config.publicUrl || '',
  max_users: '100',
  default_quota_bytes: String(config.storageQuotaBytes),
  default_max_upload_bytes: String(config.maxUploadBytes),
  default_file_limit: '500',
  updates_enabled: '0',
  auto_update: '0',
  update_branch: 'main',
  update_remote: 'origin',
  backups_enabled: '1',
  backups_interval_hours: '24',
  backups_retention: '7',
  caddy_enabled: '0',
  caddy_domain: '',
  caddy_email: '',
  caddy_mode: 'external',
  public_uploads: config.publicUploads ? '1' : '0',
  public_max_upload_bytes: String(config.maxUploadBytes),
  public_quota_bytes: String(config.storageQuotaBytes),
  public_file_limit: String(config.defaultFileLimit),
  lockdown: '0',
  invites_enabled: '1',
  preview_pages: '1',
  chunk_size_bytes: String(config.chunkSize),
  blocked_file_types: '',
  folder_public_uploads: '1',
  folder_public_upload_max_bytes: '0',
  folder_public_upload_max_files: '0',
  folder_public_upload_max_days: '0',
};

export function getSetting(key, fallback = undefined) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  if (row) return row.value;
  if (key in SETTINGS_DEFAULTS) return SETTINGS_DEFAULTS[key];
  return fallback;
}

export function setSetting(key, value) {
  const stringValue = value == null ? '' : String(value);
  db.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, stringValue, nowIso());
  return stringValue;
}

export function setSettings(values) {
  for (const [key, value] of Object.entries(values)) setSetting(key, value);
}

export function getSettings() {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const values = { ...SETTINGS_DEFAULTS };
  for (const row of rows) values[row.key] = row.value;
  return values;
}

export function userCount() {
  return Number(db.prepare('SELECT COUNT(*) AS count FROM users').get().count || 0);
}

export function setupRequired() {
  return userCount() === 0;
}

const PREFERENCE_DEFAULTS = {
  declutter: false,
  default_expiry: '',
  default_max_views: 0,
  default_folder_id: '',
  default_private: false,
  default_link_mode: 'raw',
  copy_after_upload: true,
  compress_images: 'off',
  filename_mode: 'random',
  strip_metadata: true,
};

export function getUserPreferences(userId) {
  const row = db.prepare('SELECT value FROM user_preferences WHERE user_id = ?').get(userId);
  if (!row) return { ...PREFERENCE_DEFAULTS };
  try {
    return { ...PREFERENCE_DEFAULTS, ...JSON.parse(row.value) };
  } catch {
    return { ...PREFERENCE_DEFAULTS };
  }
}

export function setUserPreferences(userId, values) {
  const current = getUserPreferences(userId);
  const next = { ...current, ...values };
  db.prepare(
    `INSERT INTO user_preferences (user_id, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(userId, JSON.stringify(next), nowIso());
  return next;
}

export function publicUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    username: user.username,
    displayName: user.display_name || null,
    email: user.email || null,
    role: user.role,
    status: user.status,
    createdAt: user.created_at,
    updatedAt: user.updated_at || user.created_at,
    lastLoginAt: user.last_login_at || null,
    mustChangePassword: Boolean(user.must_change_password),
    twoFactorEnabled: Boolean(user.two_factor_enabled),
    quotaBytes: Number(user.quota_bytes || 0),
    maxUploadBytes: Number(user.max_upload_bytes || 0),
    fileLimit: Number(user.file_limit || 0),
    lockedReason: user.locked_reason || null,
    avatarUrl: user.avatar
      ? `/api/avatars/${encodeURIComponent(user.id)}?v=${encodeURIComponent(user.avatar_updated_at || '1')}`
      : null,
    preferences: getUserPreferences(user.id),
  };
}

export function createSession(userId, userAgent = '', ip = '') {
  const id = randomId(32);
  const now = nowIso();
  db.prepare(
    'INSERT INTO sessions (id, user_id, created_at, expires_at, user_agent, ip) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(id, userId, now, Date.now() + config.sessionTtlMs, String(userAgent).slice(0, 300), ip);
  db.prepare('UPDATE users SET last_login_at = ?, updated_at = ? WHERE id = ?').run(now, now, userId);
  return id;
}

export function getSession(sessionId) {
  if (!sessionId) return null;
  const row = db
    .prepare(
      `SELECT s.id AS session_id, s.expires_at, u.*
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.id = ?`,
    )
    .get(sessionId);
  if (!row) return null;
  if (Number(row.expires_at) <= Date.now()) {
    db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
    return null;
  }
  if (row.status !== 'active') return null;
  return row;
}

export function deleteSession(sessionId) {
  if (sessionId) db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
}

export function deleteUserSessions(userId, exceptId = null) {
  if (exceptId) {
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND id != ?').run(userId, exceptId);
  } else {
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
  }
}

export function getApiTokenByHash(hash) {
  const row = db.prepare('SELECT * FROM api_tokens WHERE token_hash = ?').get(hash);
  if (!row) return null;
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(row.user_id);
  if (!user || user.status !== 'active') return null;
  db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(nowIso(), row.id);
  return { ...row, user };
}

export function getUserUsage(userId) {
  return db
    .prepare(
      `SELECT COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes
       FROM files WHERE user_id = ? AND uploaded_public = 0 AND (expires_at IS NULL OR expires_at > ?)`,
    )
    .get(userId, nowIso());
}

export function adminUserRow(user) {
  const usage = getUserUsage(user.id);
  return {
    ...publicUser(user),
    passwordHash: undefined,
    files: Number(usage.files || 0),
    storageBytes: Number(usage.bytes || 0),
    usagePercent: user.quota_bytes > 0 ? (Number(usage.bytes || 0) / user.quota_bytes) * 100 : 0,
    twoFactorEnabled: Boolean(user.two_factor_enabled),
    passkeyCount: Number(
      db.prepare('SELECT COUNT(*) AS count FROM passkeys WHERE user_id = ?').get(user.id).count || 0,
    ),
  };
}
