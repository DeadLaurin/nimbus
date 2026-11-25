import fs from 'node:fs';
import { Router } from 'express';
import multer from 'multer';
import { config } from './config.js';
import {
  db,
  getSetting,
  getSettings,
  getUserPreferences,
  getUserUsage,
  nowIso,
  publicUser,
  setupRequired,
} from './db.js';
import { requireAuth, requireSession, requireUploadAuth } from './auth.js';
import {
  assertAllowedUploadType,
  deleteFileRecord,
  folderDropMessage,
  folderDropState,
  folderUploadSettings,
  uploadLimitsFor,
} from './uploads.js';
import { extensionOf, isTruthyHeader, parseDeletesAt, parseInteger, safeOriginalName, serializeFile, shortLinkUrl } from './utils.js';
import { publicBaseUrl } from './site.js';
import { hashPassword, randomId, randomToken, sha256, shortCode } from './security.js';
import { logger } from './logger.js';
import {
  FRAME_IMAGE_LIMIT,
  normalizeFrame,
  removeFrameImageFile,
  saveFrameImage,
} from './frames.js';

export const apiRouter = Router();
const frameUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: FRAME_IMAGE_LIMIT, files: 1 },
});
const apiLog = logger.child('api');

function dayKey(date) {
  return date.toISOString().slice(0, 10);
}

function cleanUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    return url.toString();
  } catch {
    return null;
  }
}

function effectiveQuota(user) {
  return Math.max(0, Number(user.quota_bytes || 0));
}

function effectiveMaxUpload(user) {
  return Number(user.max_upload_bytes || 0) || config.maxUploadBytes;
}

function isAdmin(req) {
  return req.user?.role === 'admin';
}

function fileCountFor(req, scopeAll = false) {
  const values = [nowIso()];
  let where = 'expires_at IS NULL OR expires_at > ?';
  if (!scopeAll) {
    where += ' AND user_id = ? AND uploaded_public = 0 AND quarantined = 0';
    values.push(req.user.id);
  }
  return db
    .prepare(
      `SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes, COALESCE(SUM(views), 0) AS views
       FROM files WHERE ${where}`,
    )
    .get(...values);
}

apiRouter.get('/status', (req, res) => {
  const startedAt = new Date(Date.now() - process.uptime() * 1000).toISOString();
  let databaseOk = true;
  let databaseLatencyMs = 0;
  const dbStarted = process.hrtime.bigint();
  try {
    db.prepare('SELECT 1 AS ok').get();
  } catch {
    databaseOk = false;
  }
  databaseLatencyMs = Math.round((Number(process.hrtime.bigint() - dbStarted) / 1e6) * 10) / 10;
  let storage = { ok: fs.existsSync(config.uploadsDir), freeBytes: null, totalBytes: null };
  try {
    const stats = fs.statfsSync(config.uploadsDir);
    storage = {
      ok: true,
      freeBytes: Number(stats.bavail) * Number(stats.bsize),
      totalBytes: Number(stats.blocks) * Number(stats.bsize),
    };
  } catch {
    storage.ok = false;
  }
  const settings = getSettings();
  const fileCount = db.prepare('SELECT COUNT(*) AS count FROM files').get().count || 0;
  const userCount = db.prepare("SELECT COUNT(*) AS count FROM users WHERE status = 'active'").get().count || 0;
  res.json({
    ok: databaseOk && storage.ok,
    version: config.version,
    siteName: settings.site_name || 'Nimbus',
    siteUrl: publicBaseUrl(req),
    startedAt,
    uptimeSeconds: Math.floor(process.uptime()),
    database: { ok: databaseOk, latencyMs: databaseLatencyMs },
    storage,
    counts: { files: Number(fileCount), activeUsers: Number(userCount) },
    caddy: { mode: settings.caddy_mode || 'none', enabled: settings.caddy_enabled === '1' },
    lastBackupAt: settings.last_backup_at || null,
    now: nowIso(),
  });
});

apiRouter.get('/bootstrap', (req, res) => {
  const settings = getSettings();
  const passkeys = Number(db.prepare('SELECT COUNT(*) AS count FROM passkeys').get().count || 0);
  const publicUploads = settings.public_uploads === '1' && settings.lockdown !== '1';
  res.json({
    name: settings.site_name || 'Nimbus',
    version: config.version,
    setupRequired: setupRequired(),
    container: fs.existsSync('/.dockerenv'),
    siteUrl: publicBaseUrl(req),
    publicUploads,
    publicUploadLimits: {
      maxUploadBytes: Number(settings.public_max_upload_bytes || config.maxUploadBytes),
      quotaBytes: Number(settings.public_quota_bytes || config.storageQuotaBytes),
      fileLimit: Number(settings.public_file_limit || config.defaultFileLimit),
    },
    lockdown: settings.lockdown === '1',
    invitesEnabled: settings.invites_enabled !== '0',
    previewPages: settings.preview_pages !== '0',
    maxUploadBytes: config.maxUploadBytes,
    storageQuotaBytes: config.storageQuotaBytes,
    chunkSize: Number(settings.chunk_size_bytes || config.chunkSize),
    passkeysAvailable: passkeys > 0,
    auth: { session: true, apiTokens: true, passkeys: true, totp: true },
  });
});

apiRouter.get('/health', (_req, res) => {
  res.json({ ok: true, version: config.version, setupRequired: setupRequired() });
});

apiRouter.get('/version', (_req, res) => {
  res.json({ version: config.version });
});

apiRouter.get('/config', requireAuth, (req, res) => {
  const settings = getSettings();
  res.json({
    version: config.version,
    siteName: settings.site_name,
    siteUrl: publicBaseUrl(req),
    maxUploadBytes: effectiveMaxUpload(req.user),
    storageQuotaBytes: effectiveQuota(req.user),
    fileLimit: Number(req.user.file_limit || 0),
    chunkSize: Number(settings.chunk_size_bytes || config.chunkSize),
    publicUploads: settings.public_uploads === '1' && settings.lockdown !== '1',
    folderPublicUploads: settings.folder_public_uploads !== '0' && settings.lockdown !== '1',
    folderPublicUploadLimits: {
      maxUploadBytes: Number(settings.folder_public_upload_max_bytes || 0),
      maxFiles: Number(settings.folder_public_upload_max_files || 0),
      maxDays: Number(settings.folder_public_upload_max_days || 0),
    },
    lockdown: settings.lockdown === '1',
    setupRequired: setupRequired(),
    publicUrl: publicBaseUrl(req),
    authType: req.authType,
    user: publicUser(req.user),
    preferences: getUserPreferences(req.user.id),
  });
});

apiRouter.get('/stats', requireAuth, (req, res) => {
  const all = isAdmin(req) && String(req.query.scope || 'all') !== 'mine';
  const totals = fileCountFor(req, all);
  const now = nowIso();
  const values = [now];
  let where = 'expires_at IS NULL OR expires_at > ?';
  if (!all) {
    where += ' AND user_id = ? AND uploaded_public = 0 AND quarantined = 0';
    values.push(req.user.id);
  }
  const expiring = db
    .prepare(
      `SELECT COUNT(*) AS count FROM files
       WHERE (${where}) AND expires_at IS NOT NULL AND expires_at <= ?`,
    )
    .get(...values, new Date(Date.now() + 7 * 86_400_000).toISOString());
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const todayRow = db
    .prepare(
      `SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes FROM files
       WHERE (${where}) AND created_at >= ?`,
    )
    .get(...values, today.toISOString());

  const start = new Date();
  start.setUTCDate(start.getUTCDate() - 6);
  start.setUTCHours(0, 0, 0, 0);
  const seriesRows = db
    .prepare(
      `SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes
       FROM files WHERE (${where}) AND created_at >= ? GROUP BY day ORDER BY day ASC`,
    )
    .all(...values, start.toISOString());
  const byDay = new Map(seriesRows.map((row) => [row.day, row]));
  const viewRows = all
    ? db
        .prepare(
          `SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS views
           FROM audit_log WHERE action = 'file.view' AND created_at >= ? GROUP BY day`,
        )
        .all(start.toISOString())
    : db
        .prepare(
          `SELECT substr(a.created_at, 1, 10) AS day, COUNT(*) AS views
           FROM audit_log a JOIN files f ON f.id = a.target_id
           WHERE a.action = 'file.view' AND f.user_id = ? AND f.uploaded_public = 0
             AND a.created_at >= ? GROUP BY day`,
        )
        .all(req.user.id, start.toISOString());
  const viewsByDay = new Map(viewRows.map((row) => [row.day, row]));
  const series = [];
  for (let index = 0; index < 7; index += 1) {
    const date = new Date(start.getTime() + index * 86_400_000);
    const key = dayKey(date);
    const row = byDay.get(key);
    series.push({
      day: key,
      label: date.toLocaleDateString('en-US', { weekday: 'short' }),
      count: Number(row?.count || 0),
      bytes: Number(row?.bytes || 0),
      views: Number(viewsByDay.get(key)?.views || 0),
    });
  }

  let quotaBytes = effectiveQuota(req.user);
  if (all) {
    const quotaSummary = db
      .prepare(
        `SELECT COUNT(*) AS users,
          SUM(CASE WHEN quota_bytes = 0 THEN 1 ELSE 0 END) AS unlimited,
          SUM(CASE WHEN quota_bytes > 0 THEN quota_bytes ELSE 0 END) AS total
         FROM users WHERE status = 'active'`,
      )
      .get();
    quotaBytes = Number(quotaSummary.unlimited || 0) > 0 ? 0 : Number(quotaSummary.total || 0);
  }
  const totalBytes = Number(totals.bytes || 0);
  res.json({
    files: Number(totals.count || 0),
    bytes: totalBytes,
    views: Number(totals.views || 0),
    expiring: Number(expiring.count || 0),
    today: {
      files: Number(todayRow.count || 0),
      bytes: Number(todayRow.bytes || 0),
    },
    quotaBytes,
    quotaPercent: quotaBytes > 0 ? Math.min(100, (totalBytes / quotaBytes) * 100) : 0,
    scope: all ? 'all' : 'mine',
    series,
  });
});

function resolveOwner(req) {
  if (!isAdmin(req)) return null;
  const owner = String(req.query.owner || '').trim();
  if (!owner || owner === 'all') return null;
  if (owner === 'me') return req.user.id;
  const byId = db.prepare('SELECT id FROM users WHERE id = ?').get(owner);
  if (byId) return byId.id;
  const byName = db.prepare('SELECT id FROM users WHERE lower(username) = lower(?)').get(owner);
  return byName?.id || null;
}

function filesQuery(req) {
  const q = String(req.query.q || '').trim();
  const kind = String(req.query.kind || 'all');
  const folder = String(req.query.folder || '');
  const sort = String(req.query.sort || 'newest');
  const page = Math.max(1, parseInteger(req.query.page, 1));
  const limit = Math.min(60, Math.max(1, parseInteger(req.query.limit, 24)));
  const clauses = ['(f.expires_at IS NULL OR f.expires_at > ?)'];
  const values = [nowIso()];
  const ownerId = resolveOwner(req);
  if (!isAdmin(req)) {
    clauses.push('f.user_id = ?');
    clauses.push('f.quarantined = 0');
    values.push(req.user.id);
  } else if (ownerId) {
    clauses.push('f.user_id = ?');
    values.push(ownerId);
  }
  if (isAdmin(req)) {
    const quarantine = String(req.query.quarantine || '').toLowerCase();
    if (quarantine === 'only') clauses.push('f.quarantined = 1');
    else if (quarantine === 'hide') clauses.push('f.quarantined = 0');
  }

  if (q) {
    clauses.push('(f.name LIKE ? OR f.original_name LIKE ? OR u.username LIKE ?)');
    const search = `%${q}%`;
    values.push(search, search, search);
  }
  if (['image', 'video', 'audio'].includes(kind)) {
    clauses.push('f.mime LIKE ?');
    values.push(`${kind}/%`);
  } else if (kind === 'file') {
    clauses.push("(f.mime NOT LIKE 'image/%' AND f.mime NOT LIKE 'video/%' AND f.mime NOT LIKE 'audio/%')");
  }
  if (folder === 'unfiled') {
    clauses.push('f.folder_id IS NULL');
  } else if (folder) {
    clauses.push('f.folder_id = ?');
    values.push(folder);
  }

  const order =
    {
      oldest: 'f.created_at ASC',
      largest: 'f.size DESC',
      views: 'f.views DESC',
      name: 'f.name ASC',
      newest: 'f.created_at DESC',
    }[sort] || 'f.created_at DESC';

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
      `SELECT f.*, fo.name AS folder_name, u.username AS owner_name
       FROM files f
       JOIN users u ON u.id = f.user_id
       LEFT JOIN folders fo ON fo.id = f.folder_id
       WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?`,
    )
    .all(...values, limit, (page - 1) * limit);

  return {
    files: rows.map((row) => serializeFile(req, row)),
    total,
    page,
    pages: Math.max(1, Math.ceil(total / limit)),
    hasMore: page * limit < total,
    scope: isAdmin(req) ? (ownerId ? 'owner' : 'all') : 'mine',
  };
}

apiRouter.get('/files', requireAuth, (req, res) => {
  res.json(filesQuery(req));
});

apiRouter.get('/user/files', requireAuth, (req, res) => {
  res.json(filesQuery(req));
});

function canAccessFile(req, file) {
  if (isAdmin(req)) return true;
  return file.user_id === req.user.id && !file.quarantined;
}

apiRouter.get('/files/:id', requireAuth, (req, res) => {
  const row = db
    .prepare(
      `SELECT f.*, fo.name AS folder_name, u.username AS owner_name FROM files f
       JOIN users u ON u.id = f.user_id
       LEFT JOIN folders fo ON fo.id = f.folder_id
       WHERE f.id = ?`,
    )
    .get(req.params.id);
  if (!row || !canAccessFile(req, row)) {
    res.status(404).json({ error: 'file not found' });
    return;
  }
  res.json({ file: serializeFile(req, row) });
});

apiRouter.patch('/files/:id', requireAuth, (req, res) => {
  const row = db.prepare('SELECT * FROM files WHERE id = ?').get(req.params.id);
  if (!row || !canAccessFile(req, row)) {
    res.status(404).json({ error: 'file not found' });
    return;
  }
  const patch = {};
  if ('originalName' in (req.body || {})) {
    const name = safeOriginalName(String(req.body.originalName || '').slice(0, 180));
    if (!name) {
      res.status(400).json({ error: 'original name cannot be empty' });
      return;
    }
    try {
      assertAllowedUploadType(name, row.mime, extensionOf(name));
    } catch (error) {
      res.status(error.status || 415).json({ error: error.message });
      return;
    }
    patch.original_name = name;
  }
  if ('maxViews' in (req.body || {})) {
    patch.max_views = Math.max(0, Math.min(1_000_000, Number(req.body.maxViews) || 0));
  }
  if ('expiresAt' in (req.body || {}) || 'deletesAt' in (req.body || {})) {
    const value = req.body.expiresAt ?? req.body.deletesAt;
    if (value == null || value === '') {
      patch.expires_at = null;
    } else if (/^\d{4}-\d{2}-\d{2}T/.test(String(value))) {
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) {
        res.status(400).json({ error: 'invalid expiration date' });
        return;
      }
      patch.expires_at = date.toISOString();
    } else {
      const parsed = parseDeletesAt(value);
      if (parsed === 'invalid') {
        res.status(400).json({ error: 'invalid expiration' });
        return;
      }
      patch.expires_at = parsed;
    }
  }
  if ('password' in (req.body || {})) {
    const password = String(req.body.password || '');
    if (password && password.length < 8) {
      res.status(400).json({ error: 'file passwords must be at least 8 characters' });
      return;
    }
    if (password) {
      patch.password_hash = hashPassword(password);
      patch.protected = 1;
    } else {
      patch.password_hash = null;
      patch.protected = 0;
    }
  }
  if ('folderId' in (req.body || {})) {
    const folderId = String(req.body.folderId || '');
    if (!folderId) {
      patch.folder_id = null;
    } else {
      const folder = db
        .prepare('SELECT id FROM folders WHERE id = ? AND user_id = ?')
        .get(folderId, row.user_id);
      if (!folder) {
        res.status(400).json({ error: 'folder does not belong to this file owner' });
        return;
      }
      patch.folder_id = folder.id;
    }
  }
  if ('frame' in (req.body || {})) {
    let frame;
    try {
      frame = normalizeFrame(req.body.frame);
    } catch (error) {
      res.status(error.status || 400).json({ error: error.message });
      return;
    }
    if (frame.mode === 'image' && !row.frame_image) {
      res.status(400).json({ error: 'upload a border image before enabling that frame' });
      return;
    }
    patch.frame_mode = frame.mode === 'none' ? null : frame.mode;
    if (frame.mode === 'css') patch.frame_css = frame.css;
    else if (frame.mode === 'none') patch.frame_css = null;
    patch.frame_slice = frame.slice;
    patch.frame_width = frame.width;
    patch.page_css = frame.pageCss || null;
    patch.page_caption = frame.caption || null;
  }
  if (!Object.keys(patch).length) {
    res.json({ file: serializeFile(req, row) });
    return;
  }
  const columns = Object.keys(patch);
  db.prepare(`UPDATE files SET ${columns.map((column) => `${column} = ?`).join(', ')} WHERE id = ?`).run(
    ...columns.map((column) => patch[column]),
    row.id,
  );
  const updated = db
    .prepare(
      `SELECT f.*, fo.name AS folder_name, u.username AS owner_name FROM files f
       JOIN users u ON u.id = f.user_id
       LEFT JOIN folders fo ON fo.id = f.folder_id WHERE f.id = ?`,
    )
    .get(row.id);
  apiLog.info('file settings updated', {
    actorId: req.user.id,
    fileId: row.id,
    fields: columns,
  });
  res.json({ file: serializeFile(req, updated) });
});

apiRouter.post('/files/:id/frame', requireAuth, (req, res, next) => {
  frameUpload.single('file')(req, res, async (error) => {
    if (error) {
      const tooBig = error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE';
      res.status(tooBig ? 413 : 400).json({
        error: tooBig ? 'border image is too large (8 MB max)' : error.message,
      });
      return;
    }
    try {
      const row = db.prepare('SELECT * FROM files WHERE id = ?').get(req.params.id);
      if (!row || !canAccessFile(req, row)) {
        res.status(404).json({ error: 'file not found' });
        return;
      }
      if (!req.file?.buffer?.length) {
        res.status(400).json({ error: 'attach the border image as the "file" field' });
        return;
      }
      const previous = row.frame_image;
      const saved = await saveFrameImage(row, req.file.buffer);
      db.prepare('UPDATE files SET frame_image = ?, frame_mode = ? WHERE id = ?').run(
        saved,
        'image',
        row.id,
      );
      if (previous && previous !== saved) await removeFrameImageFile(previous);
      const updated = db
        .prepare(
          `SELECT f.*, fo.name AS folder_name, u.username AS owner_name FROM files f
           JOIN users u ON u.id = f.user_id
           LEFT JOIN folders fo ON fo.id = f.folder_id WHERE f.id = ?`,
        )
        .get(row.id);
      apiLog.info('file frame image updated', { actorId: req.user.id, fileId: row.id });
      res.json({ file: serializeFile(req, updated) });
    } catch (caught) {
      if (caught.status) {
        res.status(caught.status).json({ error: caught.message });
        return;
      }
      next(caught);
    }
  });
});

apiRouter.delete('/files/:id/frame', requireAuth, async (req, res, next) => {
  try {
    const row = db.prepare('SELECT * FROM files WHERE id = ?').get(req.params.id);
    if (!row || !canAccessFile(req, row)) {
      res.status(404).json({ error: 'file not found' });
      return;
    }
    await removeFrameImageFile(row.frame_image);
    db.prepare(
      'UPDATE files SET frame_image = NULL, frame_mode = NULL, frame_css = NULL WHERE id = ?',
    ).run(row.id);
    const updated = db
      .prepare(
        `SELECT f.*, fo.name AS folder_name, u.username AS owner_name FROM files f
         JOIN users u ON u.id = f.user_id
         LEFT JOIN folders fo ON fo.id = f.folder_id WHERE f.id = ?`,
      )
      .get(row.id);
    apiLog.info('file frame cleared', { actorId: req.user.id, fileId: row.id });
    res.json({ file: serializeFile(req, updated) });
  } catch (error) {
    next(error);
  }
});

apiRouter.delete('/files/:id', requireAuth, async (req, res, next) => {  try {
    const row = db.prepare('SELECT * FROM files WHERE id = ?').get(req.params.id);
    if (!row || !canAccessFile(req, row)) {
      res.status(404).json({ error: 'file not found' });
      return;
    }
    await deleteFileRecord(row);
    apiLog.info('file deleted', {
      actorId: req.user.id,
      ownerId: row.user_id,
      fileId: row.id,
      admin: isAdmin(req) && row.user_id !== req.user.id,
    });
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

function folderUsage(folderId) {
  return db
    .prepare(
      `SELECT COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes FROM files
       WHERE folder_id = ? AND quarantined = 0 AND (expires_at IS NULL OR expires_at > ?)`,
    )
    .get(folderId, nowIso());
}

function folderDropCount(folderId) {
  return Number(
    db
      .prepare('SELECT COUNT(*) AS count FROM files WHERE folder_id = ? AND folder_drop = 1')
      .get(folderId).count || 0,
  );
}

export function serializeFolder(req, row) {
  const state = folderDropState(row);
  const usage = row.file_count !== undefined ? null : folderUsage(row.id);
  const files = row.file_count !== undefined ? Number(row.file_count || 0) : Number(usage.files || 0);
  const bytes = row.bytes !== undefined ? Number(row.bytes || 0) : Number(usage.bytes || 0);
  const dropFiles = row.drop_count !== undefined ? Number(row.drop_count || 0) : state.used;
  const enabled = Boolean(row.public_upload_enabled) && Boolean(row.public_upload_token);
  return {
    id: row.id,
    name: row.name,
    color: row.color,
    files,
    bytes,
    isPublic: Boolean(row.is_public),
    publicUrl: row.is_public ? `${publicBaseUrl(req)}/f/${encodeURIComponent(row.id)}` : null,
    publicUpload: enabled,
    uploadUrl:
      enabled && row.public_upload_token
        ? `${publicBaseUrl(req)}/d/${encodeURIComponent(row.public_upload_token)}`
        : null,
    uploadClosesAt: row.public_upload_closes_at || null,
    uploadMaxFiles: Number(row.public_upload_max_files || 0),
    uploadFiles: dropFiles,
    uploadOpen: enabled && state.open,
    uploadClosedReason: enabled ? state.reason : 'off',
    uploadMaxUploadBytes: state.maxUploadBytes,
    createdAt: row.created_at,
  };
}

function parseFolderDateTime(value) {
  if (value == null || value === '') return null;
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime())) return 'invalid';
  return date.toISOString();
}

apiRouter.get('/folders', requireAuth, (req, res) => {
  const rows = db
    .prepare(
      `SELECT fo.*, COUNT(f.id) AS file_count, COALESCE(SUM(f.size), 0) AS bytes,
         (SELECT COUNT(*) FROM files fd WHERE fd.folder_id = fo.id AND fd.folder_drop = 1) AS drop_count
       FROM folders fo
       LEFT JOIN files f ON f.folder_id = fo.id AND (f.expires_at IS NULL OR f.expires_at > ?) AND f.quarantined = 0
       WHERE fo.user_id = ?
       GROUP BY fo.id ORDER BY fo.created_at ASC`,
    )
    .all(nowIso(), req.user.id);
  res.json({ folders: rows.map((row) => serializeFolder(req, row)) });
});

apiRouter.post('/folders', requireAuth, (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 48);
  if (!name) {
    res.status(400).json({ error: 'folder name is required' });
    return;
  }
  const existing = db
    .prepare('SELECT id FROM folders WHERE user_id = ? AND lower(name) = lower(?)')
    .get(req.user.id, name);
  if (existing) {
    res.status(409).json({ error: 'a folder with that name already exists' });
    return;
  }
  const colors = ['amber', 'sky', 'green', 'rose', 'violet'];
  const color = colors.includes(req.body?.color) ? req.body.color : 'amber';
  const id = randomId(8);
  db.prepare(
    'INSERT INTO folders (id, user_id, name, color, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(id, req.user.id, name, color, nowIso());
  const created = db.prepare('SELECT * FROM folders WHERE id = ?').get(id);
  res.status(201).json({ folder: serializeFolder(req, created) });
});

apiRouter.patch('/folders/:id', requireAuth, (req, res) => {
  const row = db.prepare('SELECT * FROM folders WHERE id = ?').get(req.params.id);
  if (!row || (row.user_id !== req.user.id && !isAdmin(req))) {
    res.status(404).json({ error: 'folder not found' });
    return;
  }
  const body = req.body || {};
  const keys = ['isPublic', 'publicUpload', 'uploadClosesAt', 'uploadMaxFiles', 'rotateUploadToken'];
  if (!keys.some((key) => key in body)) {
    res.status(400).json({ error: 'no folder settings supplied' });
    return;
  }
  const patch = {};
  const settings = folderUploadSettings();

  if ('isPublic' in body) {
    patch.is_public =
      body.isPublic === true || body.isPublic === 1 || body.isPublic === 'true' ? 1 : 0;
  }

  if ('uploadMaxFiles' in body) {
    let max = parseInteger(body.uploadMaxFiles, 0);
    if (max < 0) max = 0;
    if (settings.maxFiles > 0 && (max === 0 || max > settings.maxFiles)) max = settings.maxFiles;
    patch.public_upload_max_files = max;
  }

  if ('uploadClosesAt' in body) {
    const parsed = parseFolderDateTime(body.uploadClosesAt);
    if (parsed === 'invalid') {
      res.status(400).json({ error: 'uploadClosesAt must be a valid date' });
      return;
    }
    if (parsed && settings.maxDays > 0) {
      const latest = Date.now() + settings.maxDays * 86_400_000;
      if (new Date(parsed).getTime() > latest) {
        res.status(400).json({
          error: `upload links may stay open for at most ${settings.maxDays} day${settings.maxDays === 1 ? '' : 's'}`,
        });
        return;
      }
    }
    patch.public_upload_closes_at = parsed;
  }

  if ('publicUpload' in body) {
    const enabled =
      body.publicUpload === true || body.publicUpload === 1 || body.publicUpload === 'true';
    if (enabled) {
      patch.public_upload_enabled = 1;
      if (row.public_upload_token) {
        patch.public_upload_token = row.public_upload_token;
        patch.public_upload_created_at = row.public_upload_created_at || nowIso();
      } else {
        patch.public_upload_token = randomToken('drp');
        patch.public_upload_created_at = nowIso();
      }
    } else {
      patch.public_upload_enabled = 0;
      patch.public_upload_token = null;
      patch.public_upload_closes_at = null;
      patch.public_upload_created_at = null;
    }
  }

  if ('rotateUploadToken' in body && body.rotateUploadToken) {
    if (!row.public_upload_enabled && !('publicUpload' in body)) {
      res.status(400).json({ error: 'enable public uploads before rotating the link' });
      return;
    }
    if (row.public_upload_enabled) {
      patch.public_upload_token = randomToken('drp');
      patch.public_upload_created_at = nowIso();
    }
  }

  if (!Object.keys(patch).length) {
    res.json({ folder: serializeFolder(req, row) });
    return;
  }
  const columns = Object.keys(patch);
  db.prepare(
    `UPDATE folders SET ${columns.map((column) => `${column} = ?`).join(', ')} WHERE id = ?`,
  ).run(...columns.map((column) => patch[column]), row.id);
  const updated = db.prepare('SELECT * FROM folders WHERE id = ?').get(row.id);
  apiLog.info('folder updated', { actorId: req.user.id, folderId: row.id, fields: columns });
  res.json({ folder: serializeFolder(req, updated) });
});

apiRouter.get('/public/folders/:token', (req, res) => {
  const row = db
    .prepare(
      `SELECT fo.*, u.username AS owner_name, u.display_name AS owner_display
       FROM folders fo JOIN users u ON u.id = fo.user_id
       WHERE fo.public_upload_token = ?`,
    )
    .get(String(req.params.token || ''));
  if (!row) {
    res.status(404).json({ error: 'upload link not found' });
    return;
  }
  const owner = db.prepare('SELECT * FROM users WHERE id = ?').get(row.user_id);
  const state = folderDropState(row);
  const ownerLimit = owner ? uploadLimitsFor(owner, false).maxUploadBytes : config.maxUploadBytes;
  const maxUploadBytes =
    state.maxUploadBytes > 0
      ? Math.min(ownerLimit, state.maxUploadBytes)
      : Math.min(ownerLimit, config.maxUploadBytes);
  res.json({
    folder: {
      id: row.id,
      name: row.name,
      owner: row.owner_display || row.owner_name,
      ownerUsername: row.owner_name,
      open: state.open,
      reason: state.reason,
      message: state.open ? null : folderDropMessage(state.reason),
      used: state.used,
      maxFiles: state.maxFiles,
      closesAt: state.closesAt,
      maxUploadBytes,
    },
  });
});

apiRouter.delete('/folders/:id', requireAuth, (req, res) => {
  const row = db.prepare('SELECT * FROM folders WHERE id = ?').get(req.params.id);
  if (!row || (row.user_id !== req.user.id && !isAdmin(req))) {
    res.status(404).json({ error: 'folder not found' });
    return;
  }
  db.prepare('UPDATE files SET folder_id = NULL WHERE folder_id = ?').run(row.id);
  db.prepare('DELETE FROM folders WHERE id = ?').run(row.id);
  res.json({ ok: true });
});

apiRouter.get('/tokens', requireSession, (req, res) => {
  const rows = db
    .prepare(
      `SELECT id, name, prefix, created_at, last_used_at FROM api_tokens
       WHERE user_id = ? ORDER BY created_at DESC`,
    )
    .all(req.user.id);
  res.json({
    tokens: rows.map((row) => ({
      id: row.id,
      name: row.name,
      prefix: row.prefix,
      createdAt: row.created_at,
      lastUsedAt: row.last_used_at,
    })),
  });
});

apiRouter.post('/tokens', requireSession, (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 48);
  if (!name) {
    res.status(400).json({ error: 'token name is required' });
    return;
  }
  const token = randomToken('nmb');
  const id = randomId(8);
  db.prepare(
    `INSERT INTO api_tokens (id, user_id, name, token_hash, prefix, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(id, req.user.id, name, sha256(token), token.slice(0, 12), nowIso());
  res.status(201).json({
    token: {
      id,
      name,
      prefix: token.slice(0, 12),
      secret: token,
      createdAt: nowIso(),
      lastUsedAt: null,
    },
  });
});

apiRouter.delete('/tokens/:id', requireSession, (req, res) => {
  const result = db
    .prepare('DELETE FROM api_tokens WHERE id = ? AND user_id = ?')
    .run(req.params.id, req.user.id);
  if (!Number(result.changes)) {
    res.status(404).json({ error: 'token not found' });
    return;
  }
  res.json({ ok: true });
});

function serializeShortLink(req, row) {
  return {
    id: row.id,
    code: row.code,
    url: row.url,
    title: row.title || null,
    shortUrl: shortLinkUrl(req, row.code),
    clicks: Number(row.clicks || 0),
    maxClicks: Number(row.max_clicks || 0),
    active: row.active !== 0,
    locked: row.locked === 1,
    expiresAt: row.expires_at || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at || row.created_at,
    ownerId: row.user_id,
    ownerName: row.owner_name || null,
  };
}

function shortLinkExpiry(value) {
  if (value == null || value === '') return null;
  if (/^\d{4}-\d{2}-\d{2}T/.test(String(value))) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return 'invalid';
    return date.toISOString();
  }
  return parseDeletesAt(value);
}

function shortLinkCode(value) {
  const code = String(value || '').trim();
  if (!code) return null;
  if (!/^[A-Za-z0-9_-]{3,32}$/.test(code)) return false;
  return code;
}

apiRouter.get('/short-links', requireAuth, (req, res) => {
  const all = isAdmin(req) && String(req.query.scope || 'all') !== 'mine';
  const rows = all
    ? db
        .prepare(
          `SELECT sl.*, u.username AS owner_name FROM short_links sl
           JOIN users u ON u.id = sl.user_id ORDER BY sl.created_at DESC LIMIT 200`,
        )
        .all()
    : db
        .prepare(
          `SELECT sl.*, u.username AS owner_name FROM short_links sl
           JOIN users u ON u.id = sl.user_id
           WHERE sl.user_id = ? ORDER BY sl.created_at DESC LIMIT 100`,
        )
        .all(req.user.id);
  res.json({
    links: rows.map((row) => serializeShortLink(req, row)),
    scope: all ? 'all' : 'mine',
  });
});

function createShortLink(req, res) {
  const target = cleanUrl(req.body?.url || req.body?.target);
  if (!target) {
    res.status(400).json({ error: 'a valid http(s) URL is required' });
    return;
  }
  const requestedCode = shortLinkCode(req.body?.code);
  if (requestedCode === false) {
    res.status(400).json({ error: 'short code must be 3-32 letters, numbers, underscores, or dashes' });
    return;
  }
  const expiry = shortLinkExpiry(req.body?.expiresAt ?? req.body?.deletesAt);
  if (expiry === 'invalid') {
    res.status(400).json({ error: 'invalid expiration date' });
    return;
  }
  let code = requestedCode || shortCode(7);
  if (requestedCode && db.prepare('SELECT 1 FROM short_links WHERE code = ?').get(code)) {
    res.status(409).json({ error: 'that short code is already in use' });
    return;
  }
  for (let attempts = 0; !requestedCode && attempts < 8; attempts += 1) {
    if (!db.prepare('SELECT 1 FROM short_links WHERE code = ?').get(code)) break;
    code = shortCode(8);
  }
  const id = randomId(8);
  const now = nowIso();
  const title = String(req.body?.title || '').trim().slice(0, 80) || null;
  const maxClicks = Math.max(0, Math.min(1_000_000, Number(req.body?.maxClicks) || 0));
  db.prepare(
    `INSERT INTO short_links (id, code, url, user_id, title, expires_at, max_clicks, active, locked, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?)`,
  ).run(id, code, target, req.user.id, title, expiry, maxClicks, now, now);
  const row = db.prepare('SELECT * FROM short_links WHERE id = ?').get(id);
  const shortUrl = shortLinkUrl(req, code);
  const payload = {
    link: serializeShortLink(req, row),
    url: shortUrl,
    shortUrl,
    code,
  };
  if (isTruthyHeader(req.headers['x-zipline-no-json'])) {
    res.type('text/plain').send(shortUrl);
    return;
  }
  res.status(201).json(payload);
}

apiRouter.patch('/short-links/:id', requireAuth, (req, res) => {
  const row = db.prepare('SELECT * FROM short_links WHERE id = ?').get(req.params.id);
  if (!row || (row.user_id !== req.user.id && !isAdmin(req))) {
    res.status(404).json({ error: 'link not found' });
    return;
  }
  const editableKeys = ['title', 'url', 'code', 'expiresAt', 'deletesAt', 'maxClicks'];
  const requestedEdits = editableKeys.filter((key) => key in (req.body || {}));
  if (row.locked && requestedEdits.length) {
    res.status(423).json({ error: 'this link is locked; unlock it before editing' });
    return;
  }
  const patch = {};
  if ('title' in (req.body || {})) patch.title = String(req.body.title || '').trim().slice(0, 80) || null;
  if ('url' in (req.body || {})) {
    const target = cleanUrl(req.body.url);
    if (!target) {
      res.status(400).json({ error: 'a valid http(s) URL is required' });
      return;
    }
    patch.url = target;
  }
  if ('code' in (req.body || {})) {
    const code = shortLinkCode(req.body.code);
    if (!code) {
      res.status(400).json({ error: 'short code must be 3-32 letters, numbers, underscores, or dashes' });
      return;
    }
    if (db.prepare('SELECT 1 FROM short_links WHERE code = ? AND id <> ?').get(code, row.id)) {
      res.status(409).json({ error: 'that short code is already in use' });
      return;
    }
    patch.code = code;
  }
  if ('expiresAt' in (req.body || {}) || 'deletesAt' in (req.body || {})) {
    const expiry = shortLinkExpiry(req.body.expiresAt ?? req.body.deletesAt);
    if (expiry === 'invalid') {
      res.status(400).json({ error: 'invalid expiration date' });
      return;
    }
    patch.expires_at = expiry;
  }
  if ('maxClicks' in (req.body || {})) {
    patch.max_clicks = Math.max(0, Math.min(1_000_000, Number(req.body.maxClicks) || 0));
  }
  if ('active' in (req.body || {})) patch.active = req.body.active ? 1 : 0;
  if ('locked' in (req.body || {})) patch.locked = req.body.locked ? 1 : 0;
  if (!Object.keys(patch).length) {
    res.json({ link: serializeShortLink(req, row) });
    return;
  }
  patch.updated_at = nowIso();
  const columns = Object.keys(patch);
  db.prepare(`UPDATE short_links SET ${columns.map((column) => `${column} = ?`).join(', ')} WHERE id = ?`).run(
    ...columns.map((column) => patch[column]),
    row.id,
  );
  const updated = db
    .prepare('SELECT sl.*, u.username AS owner_name FROM short_links sl JOIN users u ON u.id = sl.user_id WHERE sl.id = ?')
    .get(row.id);
  apiLog.info('short link updated', { actorId: req.user.id, linkId: row.id, fields: columns });
  res.json({ link: serializeShortLink(req, updated) });
});

apiRouter.post('/short-links', requireAuth, createShortLink);
apiRouter.post('/shorten', requireUploadAuth, (req, res, next) => {
  if (req.publicUpload) {
    res.status(403).json({ error: 'short links require an account' });
    return;
  }
  next();
}, createShortLink);

apiRouter.delete('/short-links/:id', requireAuth, (req, res) => {
  const row = db.prepare('SELECT * FROM short_links WHERE id = ?').get(req.params.id);
  if (!row || (row.user_id !== req.user.id && !isAdmin(req))) {
    res.status(404).json({ error: 'link not found' });
    return;
  }
  db.prepare('DELETE FROM short_links WHERE id = ?').run(row.id);
  res.json({ ok: true });
});

// ---- Reports -------------------------------------------------------------

const REPORT_REASONS = ['abuse', 'copyright', 'malware', 'privacy', 'spam', 'other'];

function reportableFile(req, file) {
  if (!file) return null;
  if (file.expires_at && new Date(file.expires_at).getTime() <= Date.now()) return null;
  if (file.quarantined && req.user?.role !== 'admin') return null;
  return file;
}

function resolveReportTarget(req) {
  const body = req.body || {};
  if (body.fileId) {
    const file = db.prepare('SELECT * FROM files WHERE id = ?').get(String(body.fileId));
    if (file) {
      const visible = reportableFile(req, file);
      return visible ? { file: visible } : null;
    }
  }
  if (body.shortCode) {
    const link = db.prepare('SELECT * FROM short_links WHERE code = ?').get(String(body.shortCode));
    if (link) return { shortLink: link };
  }
  const raw = String(body.url || '').trim();
  if (raw) {
    try {
      const url = new URL(raw, publicBaseUrl(req));
      const parts = url.pathname.split('/').filter(Boolean);
      if (parts[0] === 'u' && parts[1]) {
        const name = decodeURIComponent(parts[1]);
        const direct = db.prepare('SELECT * FROM files WHERE name = ?').get(name);
        if (direct) {
          const visible = reportableFile(req, direct);
          return visible ? { file: visible } : null;
        }
        const candidates = db.prepare('SELECT * FROM files WHERE name LIKE ?').all(`${name}.%`);
        const file = candidates.find((candidate) => candidate.name.replace(/\.[^.]+$/, '') === name);
        if (file) {
          const visible = reportableFile(req, file);
          return visible ? { file: visible } : null;
        }
      }
      if (parts[0] === 's' && parts[1]) {
        const link = db
          .prepare('SELECT * FROM short_links WHERE code = ?')
          .get(decodeURIComponent(parts[1]));
        if (link) return { shortLink: link };
      }
      const targetUrl = cleanUrl(url.toString());
      return targetUrl ? { targetUrl } : null;
    } catch {
      return null;
    }
  }
  return null;
}

apiRouter.post('/reports', requireAuth, (req, res) => {
  const reason = String(req.body?.reason || '').trim();
  const details = String(req.body?.details || '').trim().slice(0, 2000);
  if (!REPORT_REASONS.includes(reason)) {
    res.status(400).json({ error: 'a valid report reason is required' });
    return;
  }
  const target = resolveReportTarget(req);
  if (!target) {
    res.status(404).json({ error: 'could not find the file or link to report' });
    return;
  }
  const existing = db
    .prepare(
      `SELECT id FROM reports WHERE reporter_id = ? AND status IN ('open', 'reviewing')
       AND ((file_id IS NOT NULL AND file_id = ?) OR (short_link_id IS NOT NULL AND short_link_id = ?))`,
    )
    .get(req.user.id, target.file?.id || null, target.shortLink?.id || null);
  if (existing) {
    res.status(409).json({ error: 'you already have an open report for this target' });
    return;
  }
  const id = randomId(10);
  db.prepare(
    `INSERT INTO reports (
      id, reporter_id, file_id, short_link_id, target_url, reason, details, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
  ).run(
    id,
    req.user.id,
    target.file?.id || null,
    target.shortLink?.id || null,
    target.targetUrl || null,
    reason,
    details || null,
    nowIso(),
    nowIso(),
  );
  apiLog.info('report created', {
    reporterId: req.user.id,
    reportId: id,
    fileId: target.file?.id || null,
    shortLinkId: target.shortLink?.id || null,
    reason,
  });
  res.status(201).json({ report: { id, status: 'open' } });
});

apiRouter.get('/reports', requireAuth, (req, res) => {
  const rows = db
    .prepare(
      `SELECT r.*, f.original_name AS file_original_name, f.name AS file_name,
        sl.code AS short_code, sl.url AS short_target
       FROM reports r
       LEFT JOIN files f ON f.id = r.file_id
       LEFT JOIN short_links sl ON sl.id = r.short_link_id
       WHERE r.reporter_id = ? ORDER BY r.created_at DESC LIMIT 100`,
    )
    .all(req.user.id);
  res.json({
    reports: rows.map((row) => ({
      id: row.id,
      target: row.file_id
        ? { type: 'file', name: row.file_original_name || row.file_name, id: row.file_id }
        : row.short_link_id
          ? { type: 'link', code: row.short_code, url: row.short_target, id: row.short_link_id }
          : { type: 'url', url: row.target_url },
      reason: row.reason,
      details: row.details,
      status: row.status,
      resolutionNote: row.resolution_note,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    })),
  });
});

apiRouter.patch('/profile', requireSession, (req, res) => {
  const username = String(req.body?.username || '').trim().slice(0, 32);
  if (!/^[a-zA-Z0-9._-]{3,32}$/.test(username)) {
    res.status(400).json({ error: 'username must be 3-32 characters' });
    return;
  }
  const clash = db
    .prepare('SELECT id FROM users WHERE lower(username) = lower(?) AND id != ?')
    .get(username, req.user.id);
  if (clash) {
    res.status(409).json({ error: 'username is already taken' });
    return;
  }
  db.prepare('UPDATE users SET username = ?, updated_at = ? WHERE id = ?').run(
    username,
    nowIso(),
    req.user.id,
  );
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  res.json({ user: publicUser(user) });
});

apiRouter.get('/quota', requireAuth, (req, res) => {
  const usage = getUserUsage(req.user.id);
  res.json({
    quotaBytes: effectiveQuota(req.user),
    maxUploadBytes: effectiveMaxUpload(req.user),
    fileLimit: Number(req.user.file_limit || 0),
    files: Number(usage.files || 0),
    bytes: Number(usage.bytes || 0),
    settings: getSettings().site_name,
  });
});
