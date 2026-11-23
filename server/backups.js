import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Router } from 'express';
import * as tar from 'tar';
import { config } from './config.js';
import { db, getSettings, nowIso, setSetting, setupRequired } from './db.js';
import { requireAdmin } from './auth.js';
import { logger } from './logger.js';
import { recordAudit } from './audit.js';

const backupLog = logger.child('backups');
let backupRunning = false;

export function safeBackupName(name) {
  return /^nimbus-[\dTZ.-]+(?:-[a-z0-9-]+)?\.tar\.gz$/i.test(String(name));
}

export function backupPath(name) {
  if (!safeBackupName(name)) return null;
  const resolved = path.resolve(config.backupsDir, name);
  return resolved.startsWith(`${path.resolve(config.backupsDir)}${path.sep}`) ? resolved : null;
}

export function listBackups() {
  if (!fs.existsSync(config.backupsDir)) return [];
  return fs
    .readdirSync(config.backupsDir)
    .filter((name) => safeBackupName(name))
    .map((name) => {
      const stat = fs.statSync(path.join(config.backupsDir, name));
      return {
        name,
        size: stat.size,
        createdAt: stat.mtime.toISOString(),
      };
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function createBackup({ label = 'manual' } = {}) {
  if (backupRunning) {
    const error = new Error('a backup is already running');
    error.status = 409;
    throw error;
  }
  backupRunning = true;
  const started = Date.now();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safeLabel = String(label || 'manual')
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .slice(0, 24);
  const name = `nimbus-${stamp}-${safeLabel || 'manual'}.tar.gz`;
  const destination = path.join(config.backupsDir, name);
  const staging = path.join(config.tmpDir, `backup-${stamp}`);
  const snapshot = path.join(staging, 'nimbus.db');
  try {
    await fsp.mkdir(staging, { recursive: true });
    await fsp.mkdir(path.join(staging, 'uploads'), { recursive: true });
    await fsp.mkdir(path.join(staging, 'thumbnails'), { recursive: true });
    await fsp.mkdir(path.join(staging, 'frames'), { recursive: true });
    await fsp.mkdir(path.join(staging, 'avatars'), { recursive: true });

    db.prepare('VACUUM INTO ?').run(snapshot);

    // A backup must not restore live sessions. Tokens are hashed and remain.
    const snapshotDb = new DatabaseSync(snapshot);
    snapshotDb.exec(`
      DELETE FROM sessions;
      DELETE FROM login_challenges;
      DELETE FROM webauthn_challenges;
      DELETE FROM recovery_codes;
      DELETE FROM invites;
      UPDATE users SET two_factor_enabled = 0, two_factor_secret = NULL;
    `);
    snapshotDb.close();

    await fsp.cp(config.uploadsDir, path.join(staging, 'uploads'), { recursive: true });
    await fsp.cp(config.thumbsDir, path.join(staging, 'thumbnails'), { recursive: true });
    await fsp.cp(config.framesDir, path.join(staging, 'frames'), { recursive: true });
    await fsp.cp(path.join(config.dataDir, 'avatars'), path.join(staging, 'avatars'), { recursive: true });

    const counts = db
      .prepare('SELECT COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes FROM files')
      .get();
    const users = db.prepare('SELECT COUNT(*) AS count FROM users').get();
    const manifest = {
      product: 'Nimbus',
      version: config.version,
      createdAt: nowIso(),
      label: safeLabel || 'manual',
      files: Number(counts.files || 0),
      bytes: Number(counts.bytes || 0),
      users: Number(users.count || 0),
      includes: ['nimbus.db', 'uploads/', 'thumbnails/', 'frames/', 'avatars/'],
      warning: 'Restore while Nimbus is stopped. Sessions, 2FA secrets, recovery codes, and invites are omitted.',
    };
    await fsp.writeFile(path.join(staging, 'manifest.json'), JSON.stringify(manifest, null, 2));
    await tar.create(
      {
        gzip: true,
        cwd: staging,
        file: destination,
        portable: true,
        noMtime: false,
      },
      ['manifest.json', 'nimbus.db', 'uploads', 'thumbnails', 'frames', 'avatars'],
    );

    setSetting('last_backup_at', nowIso());
    backupLog.info('backup created', {
      name,
      bytes: fs.statSync(destination).size,
      durationMs: Date.now() - started,
    });
    return {
      name,
      size: fs.statSync(destination).size,
      createdAt: fs.statSync(destination).mtime.toISOString(),
      manifest,
    };
  } catch (error) {
    await fsp.rm(destination, { force: true });
    throw error;
  } finally {
    await fsp.rm(staging, { recursive: true, force: true });
    backupRunning = false;
  }
}

export async function createUserBackup(userId, { label = 'user' } = {}) {
  if (backupRunning) {
    const error = new Error('a backup is already running');
    error.status = 409;
    throw error;
  }
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  if (!user) {
    const error = new Error('user not found');
    error.status = 404;
    throw error;
  }
  backupRunning = true;
  const started = Date.now();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safeLabel = String(label || user.username)
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .slice(0, 24);
  const name = `nimbus-${stamp}-user-${safeLabel}.tar.gz`;
  const destination = path.join(config.backupsDir, name);
  const staging = path.join(config.tmpDir, `backup-user-${stamp}`);
  const snapshot = path.join(staging, 'nimbus.db');
  try {
    await fsp.mkdir(staging, { recursive: true });
    await fsp.mkdir(path.join(staging, 'uploads'), { recursive: true });
    await fsp.mkdir(path.join(staging, 'thumbnails'), { recursive: true });
    await fsp.mkdir(path.join(staging, 'frames'), { recursive: true });
    await fsp.mkdir(path.join(staging, 'avatars'), { recursive: true });

    db.prepare('VACUUM INTO ?').run(snapshot);
    const snapshotDb = new DatabaseSync(snapshot);
    snapshotDb.exec('PRAGMA foreign_keys = OFF;');
    const statements = [
      'DELETE FROM sessions',
      'DELETE FROM login_challenges',
      'DELETE FROM webauthn_challenges',
      'DELETE FROM recovery_codes',
      'DELETE FROM invites',
      'UPDATE users SET two_factor_enabled = 0, two_factor_secret = NULL',
      'DELETE FROM users WHERE id <> ?',
      'DELETE FROM folders WHERE user_id <> ?',
      'DELETE FROM files WHERE user_id <> ?',
      'DELETE FROM short_links WHERE user_id <> ?',
      'DELETE FROM api_tokens WHERE user_id <> ?',
      'DELETE FROM user_preferences WHERE user_id <> ?',
      'DELETE FROM ip_bans',
      'DELETE FROM passkeys WHERE user_id <> ?',
      'DELETE FROM recovery_codes WHERE user_id <> ?',
      'DELETE FROM partial_uploads WHERE user_id <> ?',
      'DELETE FROM audit_log WHERE user_id IS NULL OR user_id <> ?',
      'DELETE FROM reports WHERE reporter_id <> ?',
      'DELETE FROM invites WHERE created_by <> ?',
    ];
    for (const statement of statements) {
      const params = statement.includes('?') ? [user.id] : [];
      snapshotDb.prepare(statement).run(...params);
    }
    snapshotDb.close();

    const files = db
      .prepare('SELECT path, thumbnail, frame_image, size FROM files WHERE user_id = ?')
      .all(user.id);
    for (const file of files) {
      if (file.path && fs.existsSync(file.path)) {
        await fsp.copyFile(file.path, path.join(staging, 'uploads', path.basename(file.path)));
      }
      if (file.thumbnail && fs.existsSync(file.thumbnail)) {
        await fsp.copyFile(file.thumbnail, path.join(staging, 'thumbnails', path.basename(file.thumbnail)));
      }
      if (file.frame_image && fs.existsSync(file.frame_image)) {
        await fsp.copyFile(file.frame_image, path.join(staging, 'frames', path.basename(file.frame_image)));
      }
    }
    if (user.avatar) {
      const avatar = path.join(config.dataDir, 'avatars', path.basename(user.avatar));
      if (fs.existsSync(avatar)) await fsp.copyFile(avatar, path.join(staging, 'avatars', path.basename(avatar)));
    }

    const totals = db
      .prepare('SELECT COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes FROM files WHERE user_id = ?')
      .get(user.id);
    const manifest = {
      product: 'Nimbus',
      version: config.version,
      kind: 'user',
      createdAt: nowIso(),
      label: safeLabel,
      user: {
        id: user.id,
        username: user.username,
        displayName: user.display_name || null,
        email: user.email || null,
      },
      files: Number(totals.files || 0),
      bytes: Number(totals.bytes || 0),
      users: 1,
      includes: ['nimbus.db', 'uploads/', 'thumbnails/', 'frames/', 'avatars/'],
      warning: 'User-scoped snapshot. Restore manually while Nimbus is stopped. 2FA secrets, recovery codes, and invites are omitted.',
    };
    await fsp.writeFile(path.join(staging, 'manifest.json'), JSON.stringify(manifest, null, 2));
    await tar.create(
      {
        gzip: true,
        cwd: staging,
        file: destination,
        portable: true,
        noMtime: false,
      },
      ['manifest.json', 'nimbus.db', 'uploads', 'thumbnails', 'frames', 'avatars'],
    );
    setSetting('last_backup_at', nowIso());
    backupLog.info('user backup created', {
      name,
      userId: user.id,
      bytes: fs.statSync(destination).size,
      durationMs: Date.now() - started,
    });
    return {
      name,
      size: fs.statSync(destination).size,
      createdAt: fs.statSync(destination).mtime.toISOString(),
      manifest,
      user: { id: user.id, username: user.username },
    };
  } catch (error) {
    await fsp.rm(destination, { force: true });
    throw error;
  } finally {
    await fsp.rm(staging, { recursive: true, force: true });
    backupRunning = false;
  }
}

export function pruneBackups(retention) {
  const keep = Math.max(1, Number(retention) || 7);
  const backups = listBackups();
  const remove = backups.slice(keep);
  for (const backup of remove) {
    const file = backupPath(backup.name);
    if (file) fs.rmSync(file, { force: true });
  }
  if (remove.length) backupLog.info('old backups pruned', { removed: remove.length, keep });
  return remove;
}

async function scheduledBackup() {
  if (setupRequired()) return;
  const settings = getSettings();
  if (settings.backups_enabled !== '1') return;
  const intervalHours = Math.max(1, Number(settings.backups_interval_hours) || 24);
  const last = settings.last_backup_at ? new Date(settings.last_backup_at).getTime() : 0;
  if (last && Date.now() - last < intervalHours * 3_600_000) return;
  try {
    await createBackup({ label: 'scheduled' });
    pruneBackups(settings.backups_retention);
  } catch (error) {
    backupLog.error('scheduled backup failed', { error: error.message });
  }
}

export function startBackupScheduler() {
  const first = setTimeout(scheduledBackup, 5 * 60_000);
  first.unref?.();
  const timer = setInterval(scheduledBackup, 15 * 60_000);
  timer.unref?.();
}

export const backupRouter = Router();
backupRouter.use(requireAdmin);

backupRouter.get('/', (_req, res) => {
  const settings = getSettings();
  res.json({
    backups: listBackups(),
    settings: {
      enabled: settings.backups_enabled === '1',
      intervalHours: Number(settings.backups_interval_hours || 24),
      retention: Number(settings.backups_retention || 7),
      lastBackupAt: settings.last_backup_at || null,
    },
    running: backupRunning,
  });
});

backupRouter.post('/user/:id', async (req, res, next) => {
  try {
    const backup = await createUserBackup(req.params.id, { label: req.body?.label || 'user' });
    pruneBackups(getSettings().backups_retention);
    res.status(201).json({ backup });
  } catch (error) {
    next(error);
  }
});

backupRouter.post('/', async (req, res, next) => {
  try {
    const backup = await createBackup({ label: req.body?.label || 'manual' });
    pruneBackups(getSettings().backups_retention);
    res.status(201).json({ backup });
  } catch (error) {
    next(error);
  }
});

backupRouter.get('/:name/download', (req, res) => {
  const file = backupPath(req.params.name);
  if (!file || !fs.existsSync(file)) {
    res.status(404).json({ error: 'backup not found' });
    return;
  }
  recordAudit({
    userId: req.user.id,
    username: req.user.username,
    action: 'backup.download',
    targetType: 'backup',
    targetId: req.params.name,
    ip: req.ip,
    userAgent: req.headers['user-agent'] || null,
  });
  res.download(file, req.params.name, { dotfiles: 'allow' });
});

backupRouter.delete('/:name', (req, res) => {
  const file = backupPath(req.params.name);
  if (!file || !fs.existsSync(file)) {
    res.status(404).json({ error: 'backup not found' });
    return;
  }
  fs.rmSync(file, { force: true });
  backupLog.info('backup deleted', { name: req.params.name, actorId: req.user.id });
  res.json({ ok: true });
});

backupRouter.post('/prune', (_req, res) => {
  const removed = pruneBackups(getSettings().backups_retention);
  res.json({ removed: removed.length });
});
