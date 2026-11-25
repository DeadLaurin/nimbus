import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Router } from 'express';
import multer from 'multer';
import sharp from 'sharp';
import { config } from './config.js';
import { logger } from './logger.js';
import { recordAudit } from './audit.js';
import { db, getSetting, nowIso } from './db.js';
import { requireUploadAuth } from './auth.js';
import { hashPassword, randomId, sha256, verifyPassword, verifyPasswordAsync } from './security.js';
import { pdfDetails, previewKind, videoDetails, withMediaSlot } from './thumbnails.js';
import { framePreviewCss, removeFrameImageFile } from './frames.js';
import {
  extensionForMime,
  extensionForSniffedMime,
  extensionOf,
  fileKind,
  filePathUrl,
  formatBytes,
  friendlyName,
  inferMime,
  isTruthyHeader,
  parseDeletesAt,
  parseInteger,
  safeOriginalName,
  sanitizeExt,
  serializeFile,
  sniffMimeFromBuffer,
  thumbnailUrl,
} from './utils.js';

const upload = multer({
  dest: config.tmpDir,
  limits: {
    fileSize: config.maxUploadBytes,
    files: 20,
    fields: 20,
  },
});

const partialLocks = new Set();

export function uploadLimitsFor(user, publicUpload = false) {
  if (publicUpload) {
    return {
      quotaBytes: Number(getSetting('public_quota_bytes', String(config.storageQuotaBytes)) || 0),
      maxUploadBytes: Number(getSetting('public_max_upload_bytes', String(config.maxUploadBytes)) || config.maxUploadBytes),
      fileLimit: Number(getSetting('public_file_limit', String(config.defaultFileLimit)) || 0),
    };
  }
  return {
    quotaBytes: Number(user.quota_bytes || 0),
    maxUploadBytes:
      Number(user.max_upload_bytes || 0) > 0
        ? Math.min(config.maxUploadBytes, Number(user.max_upload_bytes))
        : config.maxUploadBytes,
    fileLimit: Number(user.file_limit || 0),
  };
}

function usageTotalsFor(user, publicUpload = false, excludePartialId = null) {
  const usage = publicUpload
    ? db
        .prepare(
          `SELECT COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes
           FROM files WHERE uploaded_public = 1 AND (expires_at IS NULL OR expires_at > ?)`,
        )
        .get(nowIso())
    : db
        .prepare(
          `SELECT COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes
           FROM files WHERE user_id = ? AND uploaded_public = 0 AND (expires_at IS NULL OR expires_at > ?)`,
        )
        .get(user.id, nowIso());
  const partialWhere = publicUpload
    ? "json_extract(headers, '$.publicUpload') = 1"
    : "user_id = ? AND COALESCE(json_extract(headers, '$.publicUpload'), 0) = 0";
  const partialValues = publicUpload ? [] : [user.id];
  let partialSql = `SELECT COUNT(*) AS files, COALESCE(SUM(received), 0) AS bytes FROM partial_uploads WHERE ${partialWhere}`;
  if (excludePartialId) {
    partialSql += ' AND id <> ?';
    partialValues.push(excludePartialId);
  }
  const partial = db.prepare(partialSql).get(...partialValues);
  return {
    bytes: Number(usage.bytes || 0) + Number(partial.bytes || 0),
    files: Number(usage.files || 0) + Number(partial.files || 0),
  };
}

function assertCanUpload(user, incomingBytes, publicUpload = false, excludePartialId = null) {
  const limits = uploadLimitsFor(user, publicUpload);
  if (incomingBytes > limits.maxUploadBytes) {
    const error = new Error(`file size too big for this account (${limits.maxUploadBytes} bytes)`);
    error.status = 413;
    throw error;
  }
  const total = usageTotalsFor(user, publicUpload, excludePartialId);
  if (limits.quotaBytes > 0 && total.bytes + incomingBytes > limits.quotaBytes) {
    const error = new Error('storage quota exceeded for this account');
    error.status = 413;
    throw error;
  }
  if (limits.fileLimit > 0 && total.files + 1 > limits.fileLimit) {
    const error = new Error(`file limit reached for this account (${limits.fileLimit})`);
    error.status = 413;
    throw error;
  }
  return limits;
}

export function folderUploadSettings() {
  return {
    enabled: getSetting('folder_public_uploads', '1') === '1',
    maxBytes: Number(getSetting('folder_public_upload_max_bytes', '0') || 0),
    maxFiles: Number(getSetting('folder_public_upload_max_files', '0') || 0),
    maxDays: Number(getSetting('folder_public_upload_max_days', '0') || 0),
  };
}

function effectiveFolderUploadMaxFiles(folder, adminMax = 0) {
  const own = Number(folder.public_upload_max_files || 0);
  if (own > 0 && adminMax > 0) return Math.min(own, adminMax);
  return own || adminMax;
}

export function folderDropState(folder) {
  const settings = folderUploadSettings();
  const used = Number(
    db
      .prepare('SELECT COUNT(*) AS count FROM files WHERE folder_id = ? AND folder_drop = 1')
      .get(folder.id).count || 0,
  );
  const maxFiles = effectiveFolderUploadMaxFiles(folder, settings.maxFiles);
  const configuredClose = folder.public_upload_closes_at
    ? new Date(folder.public_upload_closes_at).getTime()
    : null;
  const created = folder.public_upload_created_at
    ? new Date(folder.public_upload_created_at).getTime()
    : null;
  const lifetimeClose =
    settings.maxDays > 0 && created && Number.isFinite(created)
      ? created + settings.maxDays * 86_400_000
      : null;
  const closeMs =
    configuredClose && lifetimeClose
      ? Math.min(configuredClose, lifetimeClose)
      : configuredClose || lifetimeClose;
  const closesAt = closeMs ? new Date(closeMs).toISOString() : null;
  let reason = null;
  if (!settings.enabled) reason = 'disabled';
  else if (!folder.public_upload_enabled) reason = 'off';
  else if (closeMs && closeMs <= Date.now()) reason = 'expired';
  else if (maxFiles > 0 && used >= maxFiles) reason = 'full';
  return {
    open: !reason,
    reason,
    used,
    maxFiles,
    closesAt,
    maxUploadBytes: settings.maxBytes,
    maxDays: settings.maxDays,
  };
}

export function folderDropMessage(reason) {
  switch (reason) {
    case 'disabled':
      return 'Public folder uploads are disabled by the administrator.';
    case 'off':
      return 'This folder is not accepting uploads.';
    case 'expired':
      return 'This upload link has expired.';
    case 'full':
      return 'This upload link has reached its file limit.';
    default:
      return 'This folder is not accepting uploads.';
  }
}

const FOLDER_DROP_WINDOW_MS = 15 * 60_000;
const FOLDER_DROP_MAX_ATTEMPTS = 30;
const folderDropAttempts = new Map();

function folderDropRateAllowed(key) {
  const now = Date.now();
  const entry = folderDropAttempts.get(key);
  if (!entry || entry.resetAt <= now) {
    folderDropAttempts.set(key, { count: 1, resetAt: now + FOLDER_DROP_WINDOW_MS });
    return true;
  }
  if (entry.count >= FOLDER_DROP_MAX_ATTEMPTS) return false;
  entry.count += 1;
  return true;
}

function folderDropKey(req) {
  return String(req.ip || req.socket?.remoteAddress || 'unknown');
}

/** Validate the folder and its limits *before* multer writes anything to disk. */
function folderDropPreflight(req, res, next) {
  if (!folderDropRateAllowed(folderDropKey(req))) {
    res.status(429).json({ error: 'too many upload attempts, try again later' });
    return;
  }
  const folder = db
    .prepare('SELECT * FROM folders WHERE public_upload_token = ?')
    .get(String(req.params.token || ''));
  if (!folder) {
    res.status(404).json({ error: 'upload link not found' });
    return;
  }
  const state = folderDropState(folder);
  if (!state.open) {
    res.status(403).json({ error: folderDropMessage(state.reason), reason: state.reason });
    return;
  }
  const owner = db.prepare('SELECT * FROM users WHERE id = ?').get(folder.user_id);
  if (!owner || owner.status !== 'active') {
    res.status(423).json({ error: 'the folder owner account is not active' });
    return;
  }
  const ownerLimits = uploadLimitsFor(owner, false);
  const fileSize =
    state.maxUploadBytes > 0
      ? Math.min(ownerLimits.maxUploadBytes, state.maxUploadBytes)
      : ownerLimits.maxUploadBytes;
  let files = 20;
  if (state.maxFiles > 0) {
    const remaining = state.maxFiles - state.used;
    if (remaining <= 0) {
      res.status(403).json({ error: folderDropMessage('full'), reason: 'full' });
      return;
    }
    files = Math.min(20, remaining);
  }
  req.folderDrop = { folder, owner, fileSize, files };
  receiveFilesWith({ fileSize, files })(req, res, next);
}

const MULTIPART_SLACK_BYTES = 1024 * 1024;

/** Reject oversized requests before multer buffers them into data/tmp. */
function uploadPreflight(req, res, next) {
  try {
    const publicUpload = Boolean(req.publicUpload);
    const limits = uploadLimitsFor(req.user, publicUpload);
    const usage = usageTotalsFor(req.user, publicUpload);
    const effectiveMaxFileSize = Math.max(1, Number(limits.maxUploadBytes) || config.maxUploadBytes);
    let effectiveMaxFiles = 20;
    if (limits.fileLimit > 0) {
      const remaining = limits.fileLimit - usage.files;
      if (remaining <= 0) {
        res.status(413).json({ error: `file limit reached for this account (${limits.fileLimit})` });
        return;
      }
      effectiveMaxFiles = Math.min(20, remaining);
    }
    const contentLength = Number(req.headers['content-length'] || 0);
    if (Number.isFinite(contentLength) && contentLength > 0) {
      const slack = MULTIPART_SLACK_BYTES + 2048 * effectiveMaxFiles;
      if (contentLength > effectiveMaxFileSize * effectiveMaxFiles + slack) {
        res
          .status(413)
          .json({ error: `file size too big for this account (${limits.maxUploadBytes} bytes)` });
        return;
      }
      if (limits.quotaBytes > 0) {
        const remainingQuota = limits.quotaBytes - usage.bytes;
        if (remainingQuota <= 0 || contentLength > remainingQuota + slack) {
          res.status(413).json({ error: 'storage quota exceeded for this account' });
          return;
        }
      }
    }
    receiveFilesWith({ fileSize: effectiveMaxFileSize, files: effectiveMaxFiles })(req, res, next);
  } catch (error) {
    next(error);
  }
}

/** Drop expired rate-limit entries; called from the periodic cleanup task. */
export function cleanupUploadRateLimits() {
  const now = Date.now();
  for (const [key, entry] of folderDropAttempts) {
    if (entry.resetAt <= now) folderDropAttempts.delete(key);
  }
  for (const [key, entry] of unlockAttempts) {
    if (entry.resetAt <= now) unlockAttempts.delete(key);
  }
}

function withMulter(handler) {
  return (req, res, next) => {
    handler(req, res, (error) => {
      if (!error) {
        next();
        return;
      }
      if (error instanceof multer.MulterError) {
        const status = error.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
        res.status(status).json({
          error:
            error.code === 'LIMIT_FILE_SIZE'
              ? 'file size too big'
              : `upload error: ${error.message}`,
        });
        return;
      }
      next(error);
    });
  };
}

const receiveChunk = withMulter(upload.single('file'));

// Multer instances are cached per limit pair: building one per request is cheap
// but the cache keeps repeated uploads from churning middleware closures.
const sizedReceiverCache = new Map();

function receiveFilesWith({ fileSize, files } = {}) {
  const size = Math.max(1, Math.floor(Number(fileSize) || config.maxUploadBytes));
  const count = Math.min(20, Math.max(1, Math.floor(Number(files) || 20)));
  const key = `${size}:${count}`;
  let receiver = sizedReceiverCache.get(key);
  if (!receiver) {
    receiver = withMulter(
      multer({
        dest: config.tmpDir,
        limits: { fileSize: size, files: count, fields: 20 },
      }).array('file', count),
    );
    if (sizedReceiverCache.size >= 100) {
      sizedReceiverCache.delete(sizedReceiverCache.keys().next().value);
    }
    sizedReceiverCache.set(key, receiver);
  }
  return receiver;
}

function cleanDomain(value) {
  const first = String(value || '').split(',')[0].trim();
  if (!first) return null;
  if (/^https?:\/\//i.test(first)) return first.replace(/\/+$/, '');
  return `https://${first.replace(/\/+$/, '')}`;
}

function readOptions(req) {
  const headers = req.headers;
  let deletesAt = null;
  if (headers['x-zipline-deletes-at']) {
    const parsed = parseDeletesAt(headers['x-zipline-deletes-at']);
    if (parsed === 'invalid') {
      const error = new Error('invalid date');
      error.status = 400;
      throw error;
    }
    deletesAt = parsed;
  }

  const maxViews = parseInteger(headers['x-zipline-max-views'], 0);
  const password = String(headers['x-zipline-password'] || '');
  if (password && password.length < 8) {
    const error = new Error('file passwords must be at least 8 characters');
    error.status = 400;
    throw error;
  }
  const folderId = String(headers['x-zipline-folder'] || '') || null;
  let validFolder = null;
  if (folderId && req.user && !req.publicUpload) {
    const folder = db
      .prepare('SELECT id FROM folders WHERE id = ? AND user_id = ?')
      .get(folderId, req.user.id);
    validFolder = folder?.id || null;
  }

  return {
    deletesAt,
    format: String(headers['x-zipline-format'] || 'random').toLowerCase(),
    filename: headers['x-zipline-filename'] ? String(headers['x-zipline-filename']) : null,
    originalName: isTruthyHeader(headers['x-zipline-original-name']),
    extensionless: isTruthyHeader(headers['x-zipline-extensionless']),
    extension: sanitizeExt(headers['x-zipline-file-extension'] || ''),
    maxViews,
    passwordHash: password ? hashPassword(password) : null,
    folderId: validFolder,
    domain: cleanDomain(headers['x-zipline-domain']),
    noJson:
      isTruthyHeader(headers['x-zipline-no-json']) || isTruthyHeader(headers['no-json']),
    // Plain-text responses follow the account's link preference unless the
    // request asks for a specific shape (e.g. Shortcuts/curl wanting /p/).
    shareMode: ['preview', 'raw'].includes(String(headers['x-nimbus-share-mode'] || '').toLowerCase())
      ? String(headers['x-nimbus-share-mode']).toLowerCase()
      : '',
    stripMetadata: !['0', 'false', 'no', 'off'].includes(String(headers['x-nimbus-strip-metadata'] ?? 'true').toLowerCase()),
    publicUpload: Boolean(req.publicUpload),
    uploadIp: String(req.ip || req.socket?.remoteAddress || ''),
    uploadUserAgent: String(req.headers['user-agent'] || '').slice(0, 300),
  };
}

function dateBaseName() {
  const date = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}-${pad(
    date.getHours(),
  )}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function baseNameFor(originalName, options) {
  const originalBase = safeOriginalName(originalName).replace(/\.[^.]+$/, '');
  if (options.filename) {
    const explicit = safeOriginalName(options.filename);
    return explicit.replace(/\.[^.]+$/, '');
  }
  switch (options.format) {
    case 'name':
      return originalBase;
    case 'date':
      return dateBaseName();
    case 'uuid':
      return crypto.randomUUID();
    case 'gfycat':
    case 'random-words':
      return friendlyName();
    case 'random':
    default:
      return crypto.randomBytes(6).toString('hex');
  }
}

function resolveExtension(originalName, mime, options) {
  if (options.extension) return options.extension;
  if (options.filename) {
    const explicit = extensionOf(options.filename);
    if (explicit) return explicit;
  }
  return extensionOf(originalName) || extensionForMime(mime, 'bin');
}

function uniqueName(base, ext) {
  const sanitized = String(base)
    .replace(/[^a-zA-Z0-9._-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_.]+|[-_.]+$/g, '')
    .slice(0, 96) || randomId(7);
  let candidate = `${sanitized}${ext ? `.${ext}` : ''}`;
  let counter = 2;
  while (db.prepare('SELECT 1 FROM files WHERE name = ?').get(candidate)) {
    candidate = `${sanitized}-${counter}${ext ? `.${ext}` : ''}`;
    counter += 1;
  }
  return candidate;
}

async function generateImageDetails(filePath, ext, id, stripMetadata = true) {
  const result = { width: null, height: null, thumbnail: null, removedGps: 0 };
  try {
    let meta = await sharp(filePath, { limitInputPixels: 64_000_000, sequentialRead: true }).metadata();
    if (!meta.format) return result;
    result.width = meta.width || null;
    result.height = meta.height || null;
    const canSanitize = stripMetadata && meta.exif && ['jpeg', 'png', 'webp', 'tiff'].includes(meta.format);
    if (canSanitize) {
      const cleanPath = path.join(config.tmpDir, `${id}-clean.${ext}`);
      try {
        await sharp(filePath, { limitInputPixels: 64_000_000, sequentialRead: true }).rotate().toFile(cleanPath);
        await fsp.rename(cleanPath, filePath);
        result.removedGps = 1;
        meta = await sharp(filePath, { limitInputPixels: 64_000_000, sequentialRead: true }).metadata();
        result.width = meta.width || result.width;
        result.height = meta.height || result.height;
      } catch (error) {
        logger.warn('image metadata strip failed', { error: error.message }, 'uploads');
        await fsp.rm(cleanPath, { force: true });
      }
    }
    const thumbName = `${id}.webp`;
    const thumbPath = path.join(config.thumbsDir, thumbName);
    await sharp(filePath, { limitInputPixels: 64_000_000, sequentialRead: true })
      .rotate()
      .resize({ width: 900, height: 900, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 80 })
      .toFile(thumbPath);
    result.thumbnail = thumbPath;
  } catch (error) {
    if (error.code !== 'ENOENT') {
      logger.debug('image inspection skipped', { error: error.message }, 'uploads');
    }
  }
  return result;
}

export function assertAllowedUploadType(originalName, mime, effectiveExt = '') {
  const raw = getSetting('blocked_file_types', '');
  const tokens = String(raw || '')
    .split(/[\s,]+/)
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean);
  if (!tokens.length) return;
  const ext = String(effectiveExt || extensionOf(originalName)).toLowerCase();
  const mimeValue = String(mime || '').toLowerCase();
  for (const token of tokens) {
    const normalized = token.replace(/^\./, '');
    if (token.includes('/')) {
      if (normalized.endsWith('/*')) {
        if (mimeValue.startsWith(normalized.slice(0, -1))) {
          const error = new Error(`file type ${mimeValue} is blocked by the administrator`);
          error.status = 415;
          throw error;
        }
      } else if (mimeValue === normalized) {
        const error = new Error(`file type ${mimeValue} is blocked by the administrator`);
        error.status = 415;
        throw error;
      }
    } else if (ext && ext === normalized) {
      const error = new Error(`.${normalized} files are blocked by the administrator`);
      error.status = 415;
      throw error;
    }
  }
}

const IMAGE_EXTENSIONS = new Set(['avif', 'bmp', 'gif', 'heic', 'ico', 'jpeg', 'jpg', 'png', 'svg', 'tif', 'tiff', 'webp']);

async function readFileHead(filePath, bytes = 4096) {
  const handle = await fsp.open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/**
 * Enforce the admin blocklist against the declared type *and* the type implied
 * by the file's magic bytes, so renaming `evil.exe` to `notes.txt` (or lying
 * about the Content-Type) cannot bypass it.
 */
async function assertAllowedUploadContent({ filePath, originalName, mime, ext }) {
  assertAllowedUploadType(originalName, mime, ext);
  let head = null;
  try {
    head = await readFileHead(filePath);
  } catch {
    return;
  }
  const sniffedMime = sniffMimeFromBuffer(head);
  if (!sniffedMime) return;
  const sniffedExt = extensionForSniffedMime(sniffedMime);
  assertAllowedUploadType(
    sniffedExt ? `sniffed.${sniffedExt}` : originalName,
    sniffedMime,
    sniffedExt,
  );
}

/** Pick the right preview generator for an upload, if the type supports one. */
async function mediaDetails(filePath, ext, id, mime, stripMetadata) {
  const extension = String(ext || '').toLowerCase();
  if (String(mime).startsWith('image/') || IMAGE_EXTENSIONS.has(extension)) {
    return withMediaSlot(() => generateImageDetails(filePath, extension, id, stripMetadata));
  }
  const kind = previewKind(mime, extension);
  if (kind === 'video') return videoDetails(filePath, id);
  if (kind === 'pdf') return pdfDetails(filePath, id);
  return { width: null, height: null, thumbnail: null, removedGps: 0 };
}

function pickUploadResponseUrl(req, row, options) {
  const serialized = serializeFile(req, row, {
    domain: options.domain,
    extensionless: options.extensionless,
  });
  return serialized;
}

export async function finalizeUpload({
  req,
  filePath,
  originalName,
  mime,
  size,
  userId,
  options,
}) {
  const cleanName = safeOriginalName(originalName || 'upload');
  const owner = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  if (!owner || owner.status !== 'active') {
    const error = new Error('account is not active');
    error.status = 423;
    throw error;
  }
  assertCanUpload(owner, Number(size), Boolean(options.publicUpload), options.partialId || null);
  const ext = resolveExtension(cleanName, mime, options);
  await assertAllowedUploadContent({ filePath, originalName: cleanName, mime, ext });
  const base = baseNameFor(cleanName, options);
  const name = uniqueName(base, ext);
  const id = randomId(10);
  const destination = path.join(config.uploadsDir, name);

  await fsp.rename(filePath, destination);

  let finalSize = size;
  try {
    finalSize = (await fsp.stat(destination)).size;
  } catch {
    // Keep the multer size if stat races with the rename.
  }

  const details = await mediaDetails(destination, ext, id, mime, options.stripMetadata !== false);
  const effectiveMime = details.thumbnail
    ? inferMime(cleanName, mime)
    : mime || 'application/octet-stream';

  const row = {
    id,
    user_id: userId,
    name,
    original_name: cleanName,
    ext,
    mime: effectiveMime,
    size: finalSize,
    width: details.width,
    height: details.height,
    path: destination,
    thumbnail: details.thumbnail,
    created_at: nowIso(),
    expires_at: options.deletesAt || null,
    max_views: options.maxViews || 0,
    views: 0,
    password_hash: options.passwordHash || null,
    protected: options.passwordHash ? 1 : 0,
    removed_gps: details.removedGps,
    folder_id: options.folderId || null,
    owner_name: owner.username,
    upload_ip: options.uploadIp || null,
    upload_user_agent: options.uploadUserAgent || null,
    uploaded_public: options.publicUpload ? 1 : 0,
    folder_drop: options.folderDrop ? 1 : 0,
  };

  try {
    db.prepare(
      `INSERT INTO files (
        id, user_id, name, original_name, ext, mime, size, width, height, path,
        thumbnail, created_at, expires_at, max_views, views, password_hash,
        protected, removed_gps, folder_id, upload_ip, upload_user_agent, uploaded_public,
        folder_drop
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.id,
      row.user_id,
      row.name,
      row.original_name,
      row.ext,
      row.mime,
      row.size,
      row.width,
      row.height,
      row.path,
      row.thumbnail,
      row.created_at,
      row.expires_at,
      row.max_views,
      row.views,
      row.password_hash,
      row.protected,
      row.removed_gps,
      row.folder_id,
      row.upload_ip,
      row.upload_user_agent,
      row.uploaded_public,
      row.folder_drop,
    );
  } catch (error) {
    await fsp.rm(destination, { force: true });
    if (details.thumbnail) await fsp.rm(details.thumbnail, { force: true });
    throw error;
  }

  return pickUploadResponseUrl(req, row, options);
}

export async function deleteFileRecord(file) {
  if (!file) return;
  await fsp.rm(file.path, { force: true });
  if (file.thumbnail) await fsp.rm(file.thumbnail, { force: true });
  await removeFrameImageFile(file.frame_image);
  db.prepare('DELETE FROM files WHERE id = ?').run(file.id);
}

function parseRange(value) {
  const match = String(value || '').match(/^bytes (\d+)-(\d+)\/(\d+)$/);
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(total)) {
    return null;
  }
  return { start, end, total };
}

async function appendChunk(source, destination) {
  await pipeline(fs.createReadStream(source), fs.createWriteStream(destination, { flags: 'a' }));
}

function sharedLink(file, shareMode) {
  if (shareMode === 'preview') return file.previewUrl || file.url;
  if (shareMode === 'raw') return file.url;
  return file.shareUrl || file.url;
}

function responseForUpload(req, res, files, options) {
  if (options.noJson) {
    res
      .status(200)
      .type('text/plain')
      .send(files.map((file) => sharedLink(file, options.shareMode)).join('\n'));
    return;
  }
  res.status(200).json({
    files,
    urls: files.map((file) => file.url),
    expiresAt: files[0]?.expiresAt || null,
    deletesAt: files[0]?.expiresAt || null,
    removed_gps: Boolean(files[0]?.removedGps),
    partialSuccess: false,
  });
}

export const uploadRouter = Router();

uploadRouter.post('/upload', requireUploadAuth, uploadPreflight, async (req, res, next) => {
  try {
    const incoming = req.files || [];
    if (!incoming.length) {
      res.status(400).json({ error: 'no files' });
      return;
    }
    const options = readOptions(req);
    const files = [];
    for (let index = 0; index < incoming.length; index += 1) {
      const item = incoming[index];
      if (!item.size) {
        await fsp.rm(item.path, { force: true });
        res.status(400).json({ error: `file[${index}]: empty file` });
        return;
      }
      const originalName = safeOriginalName(item.originalname || `upload-${index + 1}`);
      const mime = inferMime(originalName, item.mimetype);
      try {
        const uploaded = await finalizeUpload({
          req,
          filePath: item.path,
          originalName,
          mime,
          size: item.size,
          userId: req.user.id,
          options,
        });
        files.push(uploaded);
      } catch (error) {
        await fsp.rm(item.path, { force: true });
        throw error;
      }
    }
    responseForUpload(req, res, files, options);
  } catch (error) {
    next(error);
  } finally {
    for (const item of req.files || []) {
      await fsp.rm(item.path, { force: true }).catch(() => {});
    }
  }
});

uploadRouter.post('/public/folders/:token/upload', folderDropPreflight, async (req, res, next) => {
  const incoming = req.files || [];
  const { folder, owner } = req.folderDrop || {};
  try {
    if (!folder || !owner) {
      res.status(404).json({ error: 'upload link not found' });
      return;
    }
    let state = folderDropState(folder);
    if (!incoming.length) {
      res.status(400).json({ error: 'no files' });
      return;
    }

    const options = {
      deletesAt: null,
      format: 'name',
      filename: null,
      originalName: true,
      extensionless: false,
      extension: '',
      maxViews: 0,
      passwordHash: null,
      folderId: folder.id,
      domain: null,
      noJson: false,
      stripMetadata: true,
      publicUpload: false,
      folderDrop: true,
      uploadIp: String(req.ip || req.socket?.remoteAddress || ''),
      uploadUserAgent: String(req.headers['user-agent'] || '').slice(0, 300),
    };

    const files = [];
    let stoppedReason = null;
    for (let index = 0; index < incoming.length; index += 1) {
      const item = incoming[index];
      state = folderDropState(folder);
      if (!state.open) {
        stoppedReason = state.reason;
        break;
      }
      if (!item.size) {
        const error = new Error(`file[${index}]: empty file`);
        error.status = 400;
        throw error;
      }
      const ownerLimits = uploadLimitsFor(owner, false);
      const cap =
        state.maxUploadBytes > 0
          ? Math.min(ownerLimits.maxUploadBytes, state.maxUploadBytes)
          : ownerLimits.maxUploadBytes;
      if (item.size > cap) {
        const error = new Error(`file size too big for this folder (${cap} bytes)`);
        error.status = 413;
        throw error;
      }
      const originalName = safeOriginalName(item.originalname || `upload-${index + 1}`);
      const mime = inferMime(originalName, item.mimetype);
      try {
        const uploaded = await finalizeUpload({
          req,
          filePath: item.path,
          originalName,
          mime,
          size: item.size,
          userId: owner.id,
          options,
        });
        files.push(uploaded);
        recordAudit({
          userId: req.user?.id || null,
          username: req.user?.username || null,
          action: 'folder.drop_upload',
          targetType: 'folder',
          targetId: folder.id,
          ip: req.ip || req.socket?.remoteAddress || null,
          userAgent: req.headers['user-agent'] || null,
          meta: { fileId: uploaded.id, name: uploaded.name, bytes: item.size, ownerId: owner.id },
        });
      } catch (error) {
        await fsp.rm(item.path, { force: true });
        throw error;
      }
    }

    if (!files.length) {
      res
        .status(403)
        .json({ error: folderDropMessage(stoppedReason || 'off'), reason: stoppedReason || 'off' });
      return;
    }

    const nextState = folderDropState(folder);
    res.status(200).json({
      files,
      urls: files.map((file) => file.url),
      stopped: stoppedReason ? folderDropMessage(stoppedReason) : null,
      folder: {
        name: folder.name,
        uploadedFiles: nextState.used,
        maxFiles: nextState.maxFiles,
        closesAt: nextState.closesAt,
        open: nextState.open,
      },
    });
  } catch (error) {
    next(error);
  } finally {
    for (const item of incoming) {
      await fsp.rm(item.path, { force: true }).catch(() => {});
    }
  }
});

uploadRouter.post('/upload/partial', requireUploadAuth, receiveChunk, async (req, res, next) => {
  try {
    if (!req.file) {
      res.status(400).json({ error: 'no chunk provided' });
      return;
    }
    const range = parseRange(req.headers['content-range']);
    if (!range) {
      await fsp.rm(req.file.path, { force: true });
      res.status(400).json({ error: 'invalid content-range, expected bytes start-end/total' });
      return;
    }
    const { start, end, total } = range;
    if (start < 0 || end < start || total <= 0 || end >= total) {
      await fsp.rm(req.file.path, { force: true });
      res.status(400).json({ error: 'invalid content-range' });
      return;
    }
    if (total > uploadLimitsFor(req.user, Boolean(req.publicUpload)).maxUploadBytes) {
      await fsp.rm(req.file.path, { force: true });
      res.status(413).json({ error: 'file size too big for this account' });
      return;
    }
    const chunkSize = end - start + 1;
    if (Number(req.file.size) !== chunkSize) {
      await fsp.rm(req.file.path, { force: true });
      res.status(400).json({
        error: `chunk size mismatch: content-range declares ${chunkSize} bytes, received ${req.file.size}`,
      });
      return;
    }

    const rawToken = String(req.headers['x-zipline-p-token'] || '').trim();
    const claimsLastChunk = isTruthyHeader(req.headers['x-zipline-p-lastchunk']);
    if (claimsLastChunk && end + 1 !== total) {
      await fsp.rm(req.file.path, { force: true });
      res.status(400).json({ error: 'last chunk must end at total size - 1' });
      return;
    }
    const lastChunk = end + 1 === total;

    if (!rawToken) {
      if (start !== 0) {
        await fsp.rm(req.file.path, { force: true });
        res.status(400).json({ error: 'the first chunk must start at byte 0' });
        return;
      }
      const options = readOptions(req);
      const originalName = safeOriginalName(
        req.headers['x-zipline-p-filename'] ||
          req.headers['x-zipline-filename'] ||
          req.file.originalname ||
          'upload',
      );
      const mime = inferMime(
        originalName,
        String(req.headers['x-zipline-p-content-type'] || req.file.mimetype || ''),
      );
      try {
        await assertAllowedUploadContent({
          filePath: req.file.path,
          originalName,
          mime,
          ext: resolveExtension(originalName, mime, options),
        });
      } catch (error) {
        await fsp.rm(req.file.path, { force: true });
        res.status(error.status || 415).json({ error: error.message });
        return;
      }
      try {
        assertCanUpload(req.user, total, Boolean(req.publicUpload));
      } catch (error) {
        await fsp.rm(req.file.path, { force: true });
        res.status(error.status || 400).json({ error: error.message });
        return;
      }
      if (!lastChunk) {
        const partialId = randomId(12);
        const token = `pc_${crypto.randomBytes(24).toString('base64url')}`;
        const partialPath = path.join(config.partialsDir, `${partialId}.part`);
        await fsp.rename(req.file.path, partialPath);
        db.prepare(
          `INSERT INTO partial_uploads (
            id, token_hash, user_id, filename, mime, ext, total, received, path,
            headers, created_at, expires_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          partialId,
          sha256(token),
          req.user.id,
          originalName,
          mime,
          resolveExtension(originalName, mime, options),
          total,
          end + 1,
          partialPath,
          JSON.stringify(options),
          nowIso(),
          Date.now() + config.partialTtlMs,
        );
        res.json({
          files: [],
          partialSuccess: true,
          partialToken: token,
          received: end + 1,
          total,
        });
        return;
      }

      // A one-request partial upload is still valid and finalizes immediately.
      try {
        const file = await finalizeUpload({
          req,
          filePath: req.file.path,
          originalName,
          mime,
          size: chunkSize,
          userId: req.user.id,
          options,
        });
        responseForUpload(req, res, [file], options);
      } catch (error) {
        await fsp.rm(req.file.path, { force: true });
        throw error;
      }
      return;
    }

    const partial = db
      .prepare('SELECT * FROM partial_uploads WHERE token_hash = ?')
      .get(sha256(rawToken));
    if (!partial) {
      await fsp.rm(req.file.path, { force: true });
      res.status(410).json({ error: 'partial upload expired or token already used' });
      return;
    }
    if (Number(partial.expires_at) <= Date.now()) {
      await fsp.rm(req.file.path, { force: true });
      await fsp.rm(partial.path, { force: true });
      db.prepare('DELETE FROM partial_uploads WHERE id = ?').run(partial.id);
      res.status(410).json({ error: 'partial upload expired' });
      return;
    }
    if (partial.user_id !== req.user.id) {
      await fsp.rm(req.file.path, { force: true });
      res.status(403).json({ error: 'partial upload belongs to another account' });
      return;
    }
    if (partialLocks.has(partial.id)) {
      await fsp.rm(req.file.path, { force: true });
      res.status(409).json({ error: 'another chunk is currently being processed' });
      return;
    }
    if (start !== Number(partial.received)) {
      await fsp.rm(req.file.path, { force: true });
      res.status(400).json({
        error: `unexpected chunk offset: expected ${partial.received}, received ${start}`,
      });
      return;
    }
    if (Number(partial.total) !== total) {
      await fsp.rm(req.file.path, { force: true });
      res.status(400).json({ error: 'total size changed during partial upload' });
      return;
    }

    partialLocks.add(partial.id);
    try {
      await appendChunk(req.file.path, partial.path);
      await fsp.rm(req.file.path, { force: true });
      const received = end + 1;
      if (received !== total) {
        const nextToken = `pc_${crypto.randomBytes(24).toString('base64url')}`;
        db.prepare(
          'UPDATE partial_uploads SET received = ?, token_hash = ?, expires_at = ? WHERE id = ?',
        ).run(received, sha256(nextToken), Date.now() + config.partialTtlMs, partial.id);
        res.json({
          files: [],
          partialSuccess: true,
          partialToken: nextToken,
          received,
          total,
        });
        return;
      }

      const options = JSON.parse(partial.headers);
      options.partialId = partial.id;
      const file = await finalizeUpload({
        req,
        filePath: partial.path,
        originalName: partial.filename,
        mime: partial.mime,
        size: total,
        userId: req.user.id,
        options,
      });
      db.prepare('DELETE FROM partial_uploads WHERE id = ?').run(partial.id);
      responseForUpload(req, res, [file], options);
    } finally {
      partialLocks.delete(partial.id);
    }
  } catch (error) {
    next(error);
  } finally {
    if (req.file?.path) {
      await fsp.rm(req.file.path, { force: true }).catch(() => {});
    }
  }
});

uploadRouter.get('/user/files/incomplete', requireUploadAuth, (req, res) => {
  if (req.publicUpload) {
    res.status(403).json({ error: 'incomplete uploads require an account' });
    return;
  }
  const rows = db
    .prepare(
      `SELECT id, filename, mime, total, received, created_at, expires_at
       FROM partial_uploads WHERE user_id = ? ORDER BY created_at DESC`,
    )
    .all(req.user.id);
  res.json({
    files: rows.map((row) => ({
      id: row.id,
      filename: row.filename,
      mime: row.mime,
      total: row.total,
      received: row.received,
      percent: row.total ? Math.round((row.received / row.total) * 100) : 0,
      status: 'PROCESSING',
      createdAt: row.created_at,
      expiresAt: new Date(Number(row.expires_at)).toISOString(),
    })),
  });
});

// ---- Public file delivery -------------------------------------------------

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

// Cloudflare's email obfuscation rewrites things like "shot@2x.png" into
// "[email protected]" (its decoder script is blocked by our CSP). These pages opt
// out with <!--email_off-->, and visible text also encodes "@" so the pattern
// never appears in the first place.
// HTML pages can change per edit. Cloudflare's "Cache Everything" rules ignore
// origin Cache-Control, but they honour these CDN directives, so previews stay
// fresh right after a frame or page-style change.
function disableEdgeCache(res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('CDN-Cache-Control', 'no-store');
  res.setHeader('Cloudflare-CDN-Cache-Control', 'no-store');
}

function escapeHtmlNoEmail(value) {
  return escapeHtml(value).replaceAll('@', '&#64;');
}

function previewFontCss() {
  let css = '';
  try {
    const assetDir = path.join(config.root, 'dist', 'assets');
    const files = fs.readdirSync(assetDir);
    const sans = files.find((name) => name.startsWith('geist-latin-wght-normal-'));
    const mono = files.find((name) => name.startsWith('geist-mono-latin-wght-normal-'));
    if (sans) {
      css += `@font-face{font-family:"Geist";src:url("/assets/${sans}") format("woff2");font-weight:100 900;font-style:normal;font-display:swap}`;
    }
    if (mono) {
      css += `@font-face{font-family:"Geist Mono";src:url("/assets/${mono}") format("woff2");font-weight:100 900;font-style:normal;font-display:swap}`;
    }
  } catch {
    // Development builds without dist fall back to system fonts.
  }
  return css;
}

function passwordGate(name, message = '') {
  const title = escapeHtml(name);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow,noarchive">
<title>Protected file · Nimbus</title>
<style>
${previewFontCss()}
:root{color-scheme:dark;--bg:oklch(0.09 0.01 260);--fg:oklch(0.95 0 0);--card:oklch(0.12 0.01 260);--muted:oklch(0.68 0.01 260);--line:oklch(0.25 0.01 260);--primary:oklch(0.75 0.15 55);--primary-fg:oklch(0.12 0.01 260)}
*{box-sizing:border-box}body{margin:0;min-height:100dvh;background:radial-gradient(800px 520px at 78% -10%,color-mix(in oklch,var(--primary) 9%,transparent),transparent 65%),var(--bg);color:var(--fg);font-family:"Geist",ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;font-size:14px;line-height:1.5}
body:before{content:"";position:fixed;inset:0;pointer-events:none;background-image:linear-gradient(to right,color-mix(in oklch,var(--line) 32%,transparent) 1px,transparent 1px),linear-gradient(to bottom,color-mix(in oklch,var(--line) 32%,transparent) 1px,transparent 1px);background-size:48px 48px;mask-image:radial-gradient(ellipse at 50% 0%,#000 0%,transparent 72%);opacity:.32}
.bar{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:11px 14px;border-bottom:1px solid color-mix(in oklch,var(--line) 65%,transparent);background:color-mix(in oklch,var(--bg) 86%,transparent);backdrop-filter:blur(18px);position:sticky;top:0;z-index:2}
.mark{display:grid;place-items:center;width:30px;height:30px;flex:none;border-radius:9px;background:var(--primary);color:var(--primary-fg);font-weight:800}.brand{display:flex;align-items:center;gap:10px;min-width:0;font-weight:650;letter-spacing:-.025em;color:inherit;text-decoration:none;border-radius:10px;outline-offset:3px}.brand:hover .brand-name,.brand:hover strong{color:var(--primary)}.brand svg{width:30px;height:30px;flex:none;border-radius:8px;box-shadow:0 2px 10px rgba(0,0,0,.25)}.brand-name{max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;transition:color .15s}.brand-sub{display:block;margin-top:1px;color:var(--muted);font-size:9px;font-weight:700;letter-spacing:.16em;text-transform:uppercase}
.actions{display:flex;gap:7px;flex-wrap:wrap}.btn{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--line);border-radius:8px;background:color-mix(in oklch,var(--card) 84%,transparent);color:var(--fg);padding:7px 10px;font-size:12px;font-weight:550;text-decoration:none}.btn:hover{background:color-mix(in oklch,var(--card) 100%,transparent)}.btn.primary{background:var(--primary);border-color:var(--primary);color:var(--primary-fg);font-weight:700}.btn.primary:hover{filter:brightness(1.05)}
main{width:min(1080px,100%);margin:0 auto;padding:22px 16px 60px}figure{margin:0;border:1px solid color-mix(in oklch,var(--line) 70%,transparent);border-radius:18px;background:color-mix(in oklch,var(--card) 78%,transparent);overflow:hidden;box-shadow:0 28px 80px rgba(0,0,0,.32);backdrop-filter:blur(10px)}
img,video{display:block;width:100%;max-height:76dvh;object-fit:contain;background:oklch(0.07 0.01 260)}audio{width:calc(100% - 32px);margin:32px 16px}
.document{display:grid;place-items:center;min-height:340px;gap:12px;background:oklch(0.07 0.01 260);color:var(--muted);text-align:center;padding:28px}.document span{display:grid;place-items:center;width:84px;height:104px;border-radius:12px;border:1px solid var(--line);background:var(--card);color:var(--primary);font-weight:800;font-size:18px;letter-spacing:.08em}.document p{max-width:90%;overflow-wrap:anywhere;color:var(--fg);font-weight:550}
figcaption{display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:13px 16px;border-top:1px solid color-mix(in oklch,var(--line) 45%,transparent);font-size:12px;color:var(--muted)}figcaption strong{color:var(--fg);font-weight:600;overflow-wrap:anywhere}
.pdf{overflow:hidden;border:1px solid color-mix(in oklch,var(--line) 70%,transparent);border-radius:18px;background:color-mix(in oklch,var(--card) 78%,transparent);box-shadow:0 28px 80px rgba(0,0,0,.32);backdrop-filter:blur(10px)}
.pdf-bar{display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:10px 12px;border-bottom:1px solid color-mix(in oklch,var(--line) 55%,transparent);background:linear-gradient(90deg,color-mix(in oklch,var(--primary) 7%,transparent),transparent 55%)}
.pdf-chip{display:inline-grid;place-items:center;min-width:42px;height:32px;padding:0 9px;border-radius:9px;border:1px solid color-mix(in oklch,var(--primary) 35%,var(--line));background:color-mix(in oklch,var(--primary) 14%,transparent);color:var(--primary);font-size:10px;font-weight:800;letter-spacing:.12em}
.pdf-title{display:flex;min-width:0;flex:1;flex-direction:column;gap:1px}.pdf-title strong{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;font-weight:600;color:var(--fg)}.pdf-title span{font-size:10px;color:var(--muted)}
.pdf-actions{display:flex;gap:7px;flex-wrap:wrap}
.pdf-stage{position:relative;height:clamp(480px,74dvh,960px);background:oklch(0.07 0.01 260)}
.pdf-stage iframe{display:block;width:100%;height:100%;border:0;background:#fff}
.pdf-foot{display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:9px 13px;border-top:1px solid color-mix(in oklch,var(--line) 45%,transparent);font-size:10px;color:var(--muted)}
@media(max-width:600px){.pdf{border-radius:14px}.pdf-stage{height:72dvh}.pdf-actions .btn{padding:6px 8px;font-size:11px}}
@media(max-width:600px){.bar{padding:9px 10px}.brand-sub{display:none}.brand svg{width:28px;height:28px}main{padding:10px 8px 32px}figure{border-radius:14px}.btn{padding:6px 8px;font-size:11px}}
</style></head>
<body><main class="card">
<a class="brand" href="/" title="Open Nimbus"><div class="mark">N</div><strong>Nimbus</strong></a>
<h1>This file is protected</h1>
<p>Enter the password shared with you to open <span class="file">${title}</span>.</p>
<form method="post" action="/u/${encodeURIComponent(name)}/unlock">
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" autofocus required>
<button type="submit">Unlock file</button>
${message ? `<div class="error">${escapeHtml(message)}</div>` : ''}
</form>
</main></body></html>`;
}

function expiredFile(file) {
  return file.expires_at && new Date(file.expires_at).getTime() <= Date.now();
}

function mapNameToFile(name) {
  const direct = db.prepare('SELECT * FROM files WHERE name = ?').get(name);
  if (direct) return direct;
  const escaped = String(name).replace(/[\\%_]/g, '\\$&');
  const candidates = db
    .prepare("SELECT * FROM files WHERE name LIKE ? ESCAPE '\\'")
    .all(`${escaped}.%`);
  return (
    candidates.find((candidate) => candidate.name.replace(/\.[^.]+$/, '') === String(name)) || null
  );
}

function hasUnlock(file, req) {
  if (!file.protected) return true;
  const raw = parseCookieHeader(req.headers.cookie);
  const token = raw[`nimbus_unlock_${file.id}`];
  return token === unlockCookieValue(file);
}

function parseCookieHeader(header = '') {
  return Object.fromEntries(
    String(header)
      .split(';')
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const index = part.indexOf('=');
        if (index < 0) return [part, ''];
        const value = part.slice(index + 1);
        try {
          return [part.slice(0, index), decodeURIComponent(value)];
        } catch {
          return [part.slice(0, index), value];
        }
      }),
  );
}

function unlockCookieValue(file) {
  return crypto
    .createHmac('sha256', config.secret)
    .update(`${file.id}:${file.password_hash}`)
    .digest('base64url');
}

function safeInlineType(mime) {
  return (
    (mime.startsWith('image/') && mime !== 'image/svg+xml') ||
    mime.startsWith('video/') ||
    mime.startsWith('audio/') ||
    mime === 'application/pdf'
  );
}

function serveStoredFile(req, res, next, { thumbnail = false } = {}) {
  const name = req.params.name;
  const file = mapNameToFile(name);
  if (!file) {
    res.status(404).type('text/plain').send('File not found');
    return;
  }
  if (expiredFile(file)) {
    deleteFileRecord(file).catch(() => {});
    res.status(410).type('text/plain').send('File expired');
    return;
  }
  if (file.quarantined && req.user?.role !== 'admin') {
    res.status(404).type('text/plain').send('File not found');
    return;
  }
  if (getSetting('lockdown') === '1' && req.user?.role !== 'admin') {
    res
      .status(503)
      .type('html')
      .send('<!doctype html><meta charset="utf-8"><title>Lockdown · Nimbus</title><body style="background:#101014;color:#f2f4f8;font-family:ui-sans-serif,system-ui;display:grid;place-items:center;min-height:100dvh;margin:0"><main style="text-align:center"><h1>Lockdown active</h1><p style="color:#9da2ad">File sharing is temporarily disabled by the administrator.</p></main></body>');
    return;
  }
  const isOwner = Boolean(
    req.user && (req.user.id === file.user_id || req.user.role === 'admin'),
  );
  if (file.protected && !isOwner && !hasUnlock(file, req)) {
    if (thumbnail) {
      res.status(401).type('text/plain').send('Protected file');
      return;
    }
    res.status(401).type('html').send(passwordGate(file.name));
    return;
  }

  if (thumbnail && !file.thumbnail) {
    res.status(404).type('text/plain').send('No thumbnail for this file');
    return;
  }
  if (thumbnail && file.max_views > 0 && Number(file.views || 0) >= Number(file.max_views)) {
    res.status(410).type('text/plain').send('View limit reached');
    return;
  }
  const target = thumbnail ? file.thumbnail : file.path;
  if (!fs.existsSync(target)) {
    res.status(404).type('text/plain').send('File missing from storage');
    return;
  }

  if (!thumbnail) {
    const nextViews = Number(file.views || 0) + 1;
    if (file.max_views > 0 && nextViews > Number(file.max_views)) {
      deleteFileRecord(file).catch(() => {});
      res.status(410).type('text/plain').send('View limit reached');
      return;
    }
    db.prepare('UPDATE files SET views = ? WHERE id = ?').run(nextViews, file.id);
    if (file.max_views > 0 && nextViews >= Number(file.max_views)) {
      setTimeout(() => {
        const latest = db.prepare('SELECT * FROM files WHERE id = ?').get(file.id);
        if (latest) deleteFileRecord(latest).catch(() => {});
      }, 1500).unref?.();
    }
  }

  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; media-src 'self'; sandbox",
  );
  res.setHeader(
    'Cache-Control',
    file.max_views > 0 || file.protected || file.expires_at
      ? 'private, no-store'
      : 'public, max-age=60, must-revalidate',
  );
  const downloadName = file.original_name || file.name;
  if (thumbnail) {
    res.setHeader('Content-Type', 'image/webp');
    res.setHeader('Content-Disposition', 'inline');
  } else {
    res.setHeader('Content-Type', file.mime || 'application/octet-stream');
    res.setHeader(
      'Content-Disposition',
      `${safeInlineType(file.mime) ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(downloadName).replace(/'/g, '%27')}`,
    );
  }
  if (!thumbnail) {
    recordAudit({
      userId: req.user?.id || null,
      username: req.user?.username || null,
      action: 'file.view',
      targetType: 'file',
      targetId: file.id,
      ip: req.ip || req.socket?.remoteAddress || null,
      userAgent: req.headers['user-agent'] || null,
      meta: { name: file.name, bytes: Number(file.size || 0), viaPublic: Boolean(file.uploaded_public) },
    });
  }
  res.sendFile(path.resolve(target), { dotfiles: 'allow' }, (error) => {
    if (error && !res.headersSent) next(error);
  });
}

export const fileRouter = Router();

// Uploaded preview-frame artwork, served next to the file it decorates.
fileRouter.get('/fr/:name', (req, res) => {
  const file = mapNameToFile(req.params.name);
  if (!file || !file.frame_image) {
    res.status(404).type('text/plain').send('No frame for this file');
    return;
  }
  if (expiredFile(file)) {
    deleteFileRecord(file).catch(() => {});
    res.status(410).type('text/plain').send('File expired');
    return;
  }
  if (file.quarantined && req.user?.role !== 'admin') {
    res.status(404).type('text/plain').send('File not found');
    return;
  }
  if (getSetting('lockdown') === '1' && req.user?.role !== 'admin') {
    res.status(503).type('text/plain').send('Lockdown active');
    return;
  }
  if (!fs.existsSync(file.frame_image)) {
    res.status(404).type('text/plain').send('Frame missing from storage');
    return;
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; sandbox");
  res.setHeader(
    'Cache-Control',
    file.max_views > 0 || file.protected || file.expires_at
      ? 'private, no-store'
      : 'public, max-age=60, must-revalidate',
  );
  res.type('image/webp').sendFile(path.resolve(file.frame_image));
});

fileRouter.get('/f/:id', (req, res) => {
  if (getSetting('lockdown') === '1') {
    res.status(503).type('text/plain').send('Lockdown active');
    return;
  }
  const folder = db
    .prepare(
      `SELECT fo.*, u.username AS owner_name FROM folders fo
       JOIN users u ON u.id = fo.user_id WHERE fo.id = ?`,
    )
    .get(req.params.id);
  if (!folder || !folder.is_public) {
    res.status(404).type('text/plain').send('Folder not found');
    return;
  }
  const files = db
    .prepare(
      `SELECT f.*, fo.name AS folder_name, u.username AS owner_name FROM files f
       JOIN users u ON u.id = f.user_id
       LEFT JOIN folders fo ON fo.id = f.folder_id
       WHERE f.folder_id = ? AND f.quarantined = 0 AND (f.expires_at IS NULL OR f.expires_at > ?)
       ORDER BY f.created_at DESC LIMIT 200`,
    )
    .all(folder.id, nowIso());
  const siteName = escapeHtml(getSetting('site_name', 'Nimbus'));
  const previewEnabled = getSetting('preview_pages', '1') !== '0';
  const drop = folderDropState(folder);
  const dropLink =
    drop.open && folder.public_upload_token
      ? `<a class="drop-link" href="/d/${encodeURIComponent(folder.public_upload_token)}">Upload files</a>`
      : '';
  const cards = files
    .map((file) => {
      const name = escapeHtmlNoEmail(file.original_name || file.name);
      const href = previewEnabled ? `/p/${encodeURIComponent(file.name)}` : filePathUrl(file);
      const thumb = !file.protected && file.thumbnail ? `/t/${encodeURIComponent(file.name)}` : null;
      const kind = fileKind(file.mime, file.ext);
      const visual = thumb
        ? `<img src="${escapeHtml(thumb)}" alt="" loading="lazy">`
        : `<div class="placeholder"><span>${escapeHtml((file.ext || kind).toUpperCase().slice(0, 5))}</span></div>`;
      return `<a class="file" href="${escapeHtml(href)}">
        <div class="thumb">${visual}${file.protected ? '<span class="lock">Protected</span>' : ''}</div>
        <div class="meta"><strong>${name}</strong><span>${escapeHtml(formatBytes(file.size))} · ${file.views} views</span></div>
      </a>`;
    })
    .join('');
  const totalBytes = files.reduce((sum, file) => sum + Number(file.size || 0), 0);
  disableEdgeCache(res);
  res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; font-src 'self'; style-src 'unsafe-inline'; base-uri 'none'");
  res.type('html').send(`<!doctype html>
<html lang="en"><head><!--email_off--><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtmlNoEmail(folder.name)} · ${siteName}</title>
<meta name="robots" content="noindex,nofollow,noarchive">
<meta name="theme-color" content="#101014">
<style>
${previewFontCss()}
:root{color-scheme:dark;--bg:oklch(0.09 0.01 260);--fg:oklch(0.95 0 0);--card:oklch(0.12 0.01 260);--muted:oklch(0.68 0.01 260);--line:oklch(0.25 0.01 260);--primary:oklch(0.75 0.15 55);--primary-fg:oklch(0.12 0.01 260)}
*{box-sizing:border-box}body{margin:0;min-height:100dvh;background:radial-gradient(800px 520px at 78% -10%,color-mix(in oklch,var(--primary) 9%,transparent),transparent 65%),var(--bg);color:var(--fg);font-family:"Geist",ui-sans-serif,system-ui,-apple-system,sans-serif}
.bar{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:11px 14px;border-bottom:1px solid color-mix(in oklch,var(--line) 65%,transparent);background:color-mix(in oklch,var(--bg) 86%,transparent);backdrop-filter:blur(18px);position:sticky;top:0;z-index:2}
.brand{display:flex;align-items:center;gap:10px;font-weight:650;letter-spacing:-.025em}.brand svg{width:30px;height:30px;border-radius:8px}.brand-name{max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.brand-sub{display:block;margin-top:1px;color:var(--muted);font-size:9px;font-weight:700;letter-spacing:.16em;text-transform:uppercase}
main{width:min(1080px,100%);margin:0 auto;padding:26px 16px 60px}header.page{display:flex;justify-content:space-between;gap:18px;align-items:flex-end;margin-bottom:18px;flex-wrap:wrap}h1{margin:0;font-size:clamp(30px,5vw,52px);letter-spacing:-.055em;line-height:1}.page p{margin:8px 0 0;color:var(--muted);font-size:13px}.count{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--line);border-radius:999px;padding:6px 10px;color:var(--muted);font-size:11px}.head-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.drop-link{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--primary);border-radius:999px;padding:7px 12px;background:var(--primary);color:var(--primary-fg);font-size:11px;font-weight:700;text-decoration:none}
.grid{display:grid;gap:12px;grid-template-columns:repeat(auto-fill,minmax(180px,1fr))}.file{display:block;border:1px solid color-mix(in oklch,var(--line) 70%,transparent);border-radius:14px;background:color-mix(in oklch,var(--card) 78%,transparent);overflow:hidden;text-decoration:none;color:var(--fg);transition:border-color .15s,transform .15s}.file:hover{border-color:color-mix(in oklch,var(--primary) 45%,var(--line));transform:translateY(-2px)}.thumb{position:relative;display:grid;place-items:center;aspect-ratio:4/3;background:#0b0b0e;overflow:hidden}.thumb img{width:100%;height:100%;object-fit:cover}.placeholder{display:grid;place-items:center;width:100%;height:100%;color:var(--primary);font-weight:800;letter-spacing:.08em}.placeholder span{border:1px solid var(--line);border-radius:10px;padding:14px 12px;background:var(--card)}.lock{position:absolute;right:7px;top:7px;border-radius:999px;background:rgba(16,16,20,.82);border:1px solid var(--line);padding:3px 7px;font-size:9px;color:var(--primary)}.meta{padding:10px 11px;display:flex;flex-direction:column;gap:3px;min-width:0}.meta strong{font-size:12px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.meta span{font-size:10px;color:var(--muted)}
.empty{border:1px dashed var(--line);border-radius:16px;padding:52px 20px;text-align:center;color:var(--muted);font-size:13px}
@media(max-width:600px){main{padding:18px 10px 40px}.grid{grid-template-columns:repeat(auto-fill,minmax(145px,1fr));gap:9px}.brand-sub{display:none}}
</style></head>
<body><header class="bar"><a class="brand" href="/" title="Open ${siteName}"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" aria-hidden="true"><rect width="64" height="64" rx="15" fill="#e9a24b"/><g transform="translate(14 14) scale(1.5)" fill="none" stroke="#1b140b" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M12 13v8"/><path d="M4 14.899A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.242"/><path d="m8 17 4-4 4 4"/></g></svg><div><span class="brand-name">${siteName}</span><span class="brand-sub">Public folder</span></div></a></header>
<main><header class="page"><div><h1>${escapeHtml(folder.name)}</h1><p>Shared by @${escapeHtml(folder.owner_name)} · ${files.length} file${files.length === 1 ? '' : 's'} · ${escapeHtml(formatBytes(totalBytes))}</p></div><div class="head-actions"><span class="count">Public folder</span>${dropLink}</div></header>
${files.length ? `<div class="grid">${cards}</div>` : '<div class="empty">This folder is empty.</div>'}
</main></body></html>`);
});

fileRouter.get('/p/:name', (req, res) => {
  const file = mapNameToFile(req.params.name);
  if (!file) {
    res.status(404).type('text/plain').send('File not found');
    return;
  }
  if (expiredFile(file)) {
    deleteFileRecord(file).catch(() => {});
    res.status(410).type('text/plain').send('File expired');
    return;
  }
  if (file.quarantined && req.user?.role !== 'admin') {
    res.status(404).type('text/plain').send('File not found');
    return;
  }
  if (getSetting('lockdown') === '1' && req.user?.role !== 'admin') {
    res.status(503).type('text/plain').send('Lockdown active');
    return;
  }
  if (getSetting('preview_pages', '1') === '0') {
    res.redirect(302, filePathUrl(file));
    return;
  }
  if (file.protected && !hasUnlock(file, req)) {
    res.redirect(302, filePathUrl(file));
    return;
  }
  const rawPath = filePathUrl(file);
  const serialized = serializeFile(req, file);
  const name = escapeHtmlNoEmail(file.original_name || file.name);
  const raw = escapeHtml(rawPath);
  const thumb = serialized.thumbnailUrl ? escapeHtml(serialized.thumbnailUrl) : raw;
  const kind = fileKind(file.mime, file.ext);
  const isPdf =
    String(file.mime || '').toLowerCase() === 'application/pdf' ||
    String(file.ext || '').toLowerCase() === 'pdf';
  const media = kind === 'image'
    ? `<img src="${raw}" alt="${name}">`
    : kind === 'video'
      ? `<video src="${raw}" controls playsinline></video>`
      : kind === 'audio'
        ? `<audio src="${raw}" controls></audio>`
        : `<div class="document"><span>${escapeHtml((file.ext || 'FILE').toUpperCase())}</span><p>${name}</p></div>`;
  const pdfViewer = isPdf
    ? `<div class="pdf">
        <div class="pdf-bar">
          <span class="pdf-chip">PDF</span>
          <div class="pdf-title"><strong>${name}</strong><span>${escapeHtml(formatBytes(file.size))}${file.views ? ` · ${file.views} views` : ''}</span></div>
          <div class="pdf-actions"><a class="btn" href="${raw}" target="_blank" rel="noreferrer">Open in new tab</a><a class="btn primary" href="${raw}" download>Download</a></div>
        </div>
        <div class="pdf-stage"><iframe src="${raw}#toolbar=1&amp;navpanes=0&amp;view=FitH" title="${name}" loading="lazy"></iframe></div>
        <div class="pdf-foot"><span>Embedded PDF viewer</span><span>Scroll, zoom, and print from the viewer toolbar.</span></div>
      </div>`
    : null;
  // Optional per-file preview frame (ShareX-style border).
  const frameCss = framePreviewCss(file);
  const pageCss = String(file.page_css || '').trim();
  const caption = String(file.page_caption || '').trim();
  const note = caption ? `<p class="note">${escapeHtmlNoEmail(caption)}</p>` : '';
  const figure = isPdf
    ? null
    : `<figure${frameCss ? ' class="framed"' : ''}>${media}<figcaption><strong>${name}</strong><span>${escapeHtml(formatBytes(file.size))}${file.views ? ` · ${file.views} views` : ''}</span></figcaption></figure>${note}`;
  const siteName = escapeHtml(getSetting('site_name', 'Nimbus'));
  disableEdgeCache(res);
  res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; media-src 'self'; frame-src 'self'; font-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'");
  res.type('html').send(`<!doctype html>
<html lang="en"><head><!--email_off--><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow,noarchive">
<title>${name} · ${siteName}</title>
<meta property="og:title" content="${name}">
<meta property="og:type" content="${kind === 'image' ? 'image' : 'website'}">
<meta property="og:image" content="${thumb}">
<meta name="theme-color" content="#101014">
<style>
${previewFontCss()}
:root{color-scheme:dark;--bg:oklch(0.09 0.01 260);--fg:oklch(0.95 0 0);--card:oklch(0.12 0.01 260);--muted:oklch(0.68 0.01 260);--line:oklch(0.25 0.01 260);--primary:oklch(0.75 0.15 55);--primary-fg:oklch(0.12 0.01 260)}
*{box-sizing:border-box}body{margin:0;min-height:100dvh;background:radial-gradient(800px 520px at 78% -10%,color-mix(in oklch,var(--primary) 9%,transparent),transparent 65%),var(--bg);color:var(--fg);font-family:"Geist",ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;font-size:14px;line-height:1.5}
body:before{content:"";position:fixed;inset:0;pointer-events:none;background-image:linear-gradient(to right,color-mix(in oklch,var(--line) 32%,transparent) 1px,transparent 1px),linear-gradient(to bottom,color-mix(in oklch,var(--line) 32%,transparent) 1px,transparent 1px);background-size:48px 48px;mask-image:radial-gradient(ellipse at 50% 0%,#000 0%,transparent 72%);opacity:.32}
.bar{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:11px 14px;border-bottom:1px solid color-mix(in oklch,var(--line) 65%,transparent);background:color-mix(in oklch,var(--bg) 86%,transparent);backdrop-filter:blur(18px);position:sticky;top:0;z-index:2}
.mark{display:grid;place-items:center;width:30px;height:30px;flex:none;border-radius:9px;background:var(--primary);color:var(--primary-fg);font-weight:800}.brand{display:flex;align-items:center;gap:10px;min-width:0;font-weight:650;letter-spacing:-.025em;color:inherit;text-decoration:none;border-radius:10px;outline-offset:3px}.brand:hover .brand-name,.brand:hover strong{color:var(--primary)}.brand svg{width:30px;height:30px;flex:none;border-radius:8px;box-shadow:0 2px 10px rgba(0,0,0,.25)}.brand-name{max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;transition:color .15s}.brand-sub{display:block;margin-top:1px;color:var(--muted);font-size:9px;font-weight:700;letter-spacing:.16em;text-transform:uppercase}
.actions{display:flex;gap:7px;flex-wrap:wrap}.btn{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--line);border-radius:8px;background:color-mix(in oklch,var(--card) 84%,transparent);color:var(--fg);padding:7px 10px;font-size:12px;font-weight:550;text-decoration:none}.btn:hover{background:color-mix(in oklch,var(--card) 100%,transparent)}.btn.primary{background:var(--primary);border-color:var(--primary);color:var(--primary-fg);font-weight:700}.btn.primary:hover{filter:brightness(1.05)}
main{width:min(1080px,100%);margin:0 auto;padding:22px 16px 60px}figure{margin:0;border:1px solid color-mix(in oklch,var(--line) 70%,transparent);border-radius:18px;background:color-mix(in oklch,var(--card) 78%,transparent);overflow:hidden;box-shadow:0 28px 80px rgba(0,0,0,.32);backdrop-filter:blur(10px)}
img,video{display:block;width:100%;max-height:76dvh;object-fit:contain;background:oklch(0.07 0.01 260)}audio{width:calc(100% - 32px);margin:32px 16px}
.document{display:grid;place-items:center;min-height:340px;gap:12px;background:oklch(0.07 0.01 260);color:var(--muted);text-align:center;padding:28px}.document span{display:grid;place-items:center;width:84px;height:104px;border-radius:12px;border:1px solid var(--line);background:var(--card);color:var(--primary);font-weight:800;font-size:18px;letter-spacing:.08em}.document p{max-width:90%;overflow-wrap:anywhere;color:var(--fg);font-weight:550}
figcaption{display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:13px 16px;border-top:1px solid color-mix(in oklch,var(--line) 45%,transparent);font-size:12px;color:var(--muted)}figcaption strong{color:var(--fg);font-weight:600;overflow-wrap:anywhere}.note{margin:14px auto 0;max-width:70ch;padding:0 4px;text-align:center;white-space:pre-line;color:var(--muted);font-size:13px;line-height:1.65}${frameCss ? `.framed{${frameCss}}` : ''}${pageCss ? `body{${pageCss}}` : ''}
.pdf{overflow:hidden;border:1px solid color-mix(in oklch,var(--line) 70%,transparent);border-radius:18px;background:color-mix(in oklch,var(--card) 78%,transparent);box-shadow:0 28px 80px rgba(0,0,0,.32);backdrop-filter:blur(10px)}
.pdf-bar{display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:10px 12px;border-bottom:1px solid color-mix(in oklch,var(--line) 55%,transparent);background:linear-gradient(90deg,color-mix(in oklch,var(--primary) 7%,transparent),transparent 55%)}
.pdf-chip{display:inline-grid;place-items:center;min-width:42px;height:32px;padding:0 9px;border-radius:9px;border:1px solid color-mix(in oklch,var(--primary) 35%,var(--line));background:color-mix(in oklch,var(--primary) 14%,transparent);color:var(--primary);font-size:10px;font-weight:800;letter-spacing:.12em}
.pdf-title{display:flex;min-width:0;flex:1;flex-direction:column;gap:1px}.pdf-title strong{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;font-weight:600;color:var(--fg)}.pdf-title span{font-size:10px;color:var(--muted)}
.pdf-actions{display:flex;gap:7px;flex-wrap:wrap}
.pdf-stage{position:relative;height:clamp(480px,74dvh,960px);background:oklch(0.07 0.01 260)}
.pdf-stage iframe{display:block;width:100%;height:100%;border:0;background:#fff}
.pdf-foot{display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:9px 13px;border-top:1px solid color-mix(in oklch,var(--line) 45%,transparent);font-size:10px;color:var(--muted)}
@media(max-width:600px){.pdf{border-radius:14px}.pdf-stage{height:72dvh}.pdf-actions .btn{padding:6px 8px;font-size:11px}}
@media(max-width:600px){.bar{padding:9px 10px}.brand-sub{display:none}.brand svg{width:28px;height:28px}main{padding:10px 8px 32px}figure{border-radius:14px}.btn{padding:6px 8px;font-size:11px}}
</style></head>
<body><header class="bar"><a class="brand" href="/" title="Open ${siteName}"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" aria-hidden="true"><rect width="64" height="64" rx="15" fill="#e9a24b"/><g transform="translate(14 14) scale(1.5)" fill="none" stroke="#1b140b" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M12 13v8"/><path d="M4 14.899A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.242"/><path d="m8 17 4-4 4 4"/></g></svg><div><span class="brand-name">${siteName}</span><span class="brand-sub">File preview</span></div></a><div class="actions"><a class="btn" href="${raw}">Raw file</a><a class="btn primary" href="${raw}" download>Download</a></div></header>
<main>${pdfViewer ? `${pdfViewer}${note}` : figure}</main></body></html>`);
});

fileRouter.get('/u/:name', (req, res, next) => serveStoredFile(req, res, next));
fileRouter.get('/t/:name', (req, res, next) => serveStoredFile(req, res, next, { thumbnail: true }));

const unlockAttempts = new Map();

function unlockAllowed(key) {
  const now = Date.now();
  const entry = unlockAttempts.get(key);
  if (!entry || entry.resetAt <= now) {
    unlockAttempts.set(key, { count: 1, resetAt: now + 15 * 60_000 });
    return true;
  }
  if (entry.count >= 8) return false;
  entry.count += 1;
  return true;
}

fileRouter.post('/u/:name/unlock', async (req, res, next) => {
  const file = mapNameToFile(req.params.name);
  if (!file) {
    res.status(404).type('text/plain').send('File not found');
    return;
  }
  // Do not let the unlock endpoint act as an existence oracle for files that
  // are already gone from public view.
  if (expiredFile(file)) {
    res.status(404).type('text/plain').send('File not found');
    return;
  }
  if (file.quarantined && req.user?.role !== 'admin') {
    res.status(404).type('text/plain').send('File not found');
    return;
  }
  if (!file.protected) {
    res.redirect(303, filePathUrl(file));
    return;
  }
  const key = `${req.ip || req.socket?.remoteAddress || 'unknown'}:${file.id}`;
  if (!unlockAllowed(key)) {
    recordAudit({
      userId: req.user?.id || null,
      username: req.user?.username || null,
      action: 'file.unlock_rate_limited',
      targetType: 'file',
      targetId: file.id,
      ip: req.ip || req.socket?.remoteAddress || null,
      userAgent: req.headers['user-agent'] || null,
    });
    res.status(429).type('text/plain').send('Too many password attempts. Try again later.');
    return;
  }
  const password = String(req.body?.password || '');
  try {
    if (!(await verifyPasswordAsync(password, file.password_hash))) {
      recordAudit({
        userId: req.user?.id || null,
        username: req.user?.username || null,
        action: 'file.unlock_failed',
        targetType: 'file',
        targetId: file.id,
        ip: req.ip || req.socket?.remoteAddress || null,
        userAgent: req.headers['user-agent'] || null,
      });
      res.status(401).type('html').send(passwordGate(file.name, 'That password does not match.'));
      return;
    }
  } catch (error) {
    next(error);
    return;
  }
  unlockAttempts.delete(key);
  res.cookie(`nimbus_unlock_${file.id}`, unlockCookieValue(file), {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.secureCookies,
    path: '/',
    maxAge: 60 * 60 * 1000,
  });
  res.redirect(303, filePathUrl(file));
});


