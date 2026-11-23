import crypto from 'node:crypto';
import path from 'node:path';
import { absoluteUrl } from './site.js';
import { getSetting, getUserPreferences } from './db.js';
import { frameForFile } from './frames.js';

const MIME_BY_EXT = {
  avif: 'image/avif',
  bmp: 'image/bmp',
  gif: 'image/gif',
  heic: 'image/heic',
  ico: 'image/x-icon',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  png: 'image/png',
  svg: 'image/svg+xml',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  webp: 'image/webp',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  flac: 'audio/flac',
  m4a: 'audio/mp4',
  pdf: 'application/pdf',
  json: 'application/json',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  zip: 'application/zip',
  rar: 'application/vnd.rar',
  '7z': 'application/x-7z-compressed',
  tar: 'application/x-tar',
  gz: 'application/gzip',
  css: 'text/css',
  js: 'text/javascript',
  html: 'text/html',
  apk: 'application/vnd.android.package-archive',
  exe: 'application/vnd.microsoft.portable-executable',
};

const EXT_BY_MIME = Object.fromEntries(
  Object.entries(MIME_BY_EXT).map(([ext, mime]) => [mime, ext]),
);

export function extensionOf(filename = '') {
  const ext = path.extname(filename).slice(1).toLowerCase();
  return /^[a-z0-9]{1,12}$/.test(ext) ? ext : '';
}

export function sanitizeExt(value = '') {
  return String(value)
    .toLowerCase()
    .replace(/^\./, '')
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 12);
}

export function inferMime(filename, provided = '') {
  const ext = extensionOf(filename);
  const fromExt = MIME_BY_EXT[ext];
  const clean = String(provided || '').split(';')[0].trim().toLowerCase();
  if (clean && clean !== 'application/octet-stream') return clean;
  return fromExt || 'application/octet-stream';
}

export function extensionForMime(mime, fallback = 'bin') {
  return EXT_BY_MIME[String(mime).split(';')[0]] || sanitizeExt(fallback) || 'bin';
}

export function fileKind(mime = '', ext = '') {
  const type = String(mime).toLowerCase();
  if (type.startsWith('image/')) return 'image';
  if (type.startsWith('video/')) return 'video';
  if (type.startsWith('audio/')) return 'audio';
  if (['pdf', 'txt', 'md', 'csv', 'json'].includes(ext)) return 'document';
  return 'file';
}

export function safeOriginalName(name = 'upload') {
  const base = path.basename(String(name)).replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return (base || 'upload').slice(0, 180);
}

const ADJECTIVES = [
  'amber', 'ancient', 'brisk', 'calm', 'clever', 'cosmic', 'crimson', 'dapper',
  'distant', 'eager', 'electric', 'fuzzy', 'gentle', 'golden', 'hidden', 'jolly',
  'lunar', 'misty', 'nimble', 'quiet', 'rapid', 'silent', 'silver', 'sunny',
  'tiny', 'velvet', 'wandering', 'wild', 'witty', 'young',
];

const NOUNS = [
  'badger', 'bear', 'bison', 'crane', 'crow', 'deer', 'dolphin', 'eagle',
  'falcon', 'ferret', 'fox', 'gecko', 'heron', 'koala', 'lemur', 'lion',
  'lynx', 'marmot', 'moth', 'otter', 'owl', 'panda', 'raven', 'seal',
  'shark', 'sparrow', 'tiger', 'turtle', 'whale', 'wolf',
];

export function friendlyName() {
  const pick = (list) => list[Math.floor(Math.random() * list.length)];
  return `${pick(ADJECTIVES)}-${pick(ADJECTIVES)}-${pick(NOUNS)}`;
}

export function parseDeletesAt(value) {
  if (!value) return null;
  const raw = String(value).trim();
  if (!raw || raw === 'never') return null;
  if (raw.startsWith('date=')) {
    const date = new Date(raw.slice(5));
    return Number.isNaN(date.getTime()) ? 'invalid' : date.toISOString();
  }
  const match = raw.match(/^(\d+(?:\.\d+)?)\s*(s|m|h|d|w)$/i);
  if (!match) {
    const date = new Date(raw);
    return Number.isNaN(date.getTime()) ? 'invalid' : date.toISOString();
  }
  const amount = Number(match[1]);
  const unitMs = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[
    match[2].toLowerCase()
  ];
  return new Date(Date.now() + amount * unitMs).toISOString();
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const power = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** power;
  return `${value >= 10 || power === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[power]}`;
}

export function filePathUrl(file) {
  return `/u/${encodeURIComponent(file.name)}`;
}

export function thumbnailUrl(file) {
  return file.thumbnail ? `/t/${encodeURIComponent(file.name)}` : null;
}

export function shortLinkUrl(req, code) {
  return absoluteUrl(req, `/s/${encodeURIComponent(code)}`);
}

export function serializeFile(req, file, extra = {}) {
  const pathname = extra.extensionless
    ? `/u/${encodeURIComponent(file.name.replace(/\.[^.]+$/, ''))}`
    : filePathUrl(file);
  const thumb = thumbnailUrl(file);
  const frame = frameForFile(file);
  // A per-customization token keeps preview URLs out of any stale CDN cache.
  const frameToken = frame
    ? crypto
        .createHash('sha1')
        .update(
          JSON.stringify([
            frame.mode,
            frame.css,
            frame.slice,
            frame.width,
            frame.imageUrl,
            frame.pageCss,
            frame.caption,
          ]),
        )
        .digest('hex')
        .slice(0, 8)
    : null;
  const rawUrl = extra.domain ? `${extra.domain}${pathname}` : absoluteUrl(req, pathname);
  const previewPath = `/p/${encodeURIComponent(file.name)}`;
  const previewEnabled = getSetting('preview_pages', '1') !== '0';
  const prefs = req.user?.id
    ? (req._nimbusPreferences ||= getUserPreferences(req.user.id))
    : null;
  const preferPreview = prefs?.default_link_mode === 'preview';
  const previewUrl = previewEnabled
    ? `${
        extra.domain ? `${extra.domain}${previewPath}` : absoluteUrl(req, previewPath)
      }${frameToken ? `?f=${frameToken}` : ''}`
    : null;
  return {
    id: file.id,
    name: file.name,
    originalName: file.original_name,
    ext: file.ext,
    mime: file.mime,
    type: file.mime,
    size: file.size,
    width: file.width || null,
    height: file.height || null,
    kind: fileKind(file.mime, file.ext),
    url: rawUrl,
    rawUrl,
    previewUrl,
    shareUrl: preferPreview && previewUrl ? previewUrl : rawUrl,
    path: pathname,
    thumbnailUrl: thumb ? absoluteUrl(req, thumb) : null,
    createdAt: file.created_at,
    expiresAt: file.expires_at || null,
    maxViews: file.max_views || 0,
    views: file.views || 0,
    protected: Boolean(file.protected),
    removedGps: Boolean(file.removed_gps),
    ownerId: file.user_id || null,
    ownerName: file.owner_name || null,
    uploadIp: req.user?.role === 'admin' ? file.upload_ip || null : undefined,
    uploadUserAgent: req.user?.role === 'admin' ? file.upload_user_agent || null : undefined,
    viaPublic: req.user?.role === 'admin' ? Boolean(file.uploaded_public) : undefined,
    quarantined: Boolean(file.quarantined),
    quarantinedAt: req.user?.role === 'admin' ? file.quarantined_at || null : undefined,
    quarantineReason: req.user?.role === 'admin' ? file.quarantine_reason || null : undefined,
    folderId: file.folder_id || null,
    folderName: file.folder_name || null,
    frame,
  };
}

export function isTruthyHeader(value) {
  return ['1', 'true', 'yes', 'on'].includes(String(value || '').toLowerCase());
}

export function parseInteger(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : fallback;
}
