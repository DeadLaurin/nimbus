#!/usr/bin/env node
/**
 * Import a Zipline v4 export into Nimbus.
 *
 * - Users:  recreated (argon2 hashes are not portable -> temporary passwords)
 * - Folders/parentless, short links, files: imported, IDs/filenames preserved
 * - Uploads: expected to already live in <DATA_DIR>/uploads (copied 1:1)
 * - Thumbnails: regenerated as WebP <id>.webp in <DATA_DIR>/thumbnails
 *
 * Usage: node scripts/import-zipline.mjs /path/to/export.json [--dry-run]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const APP = path.resolve(import.meta.dirname, '..');
process.loadEnvFile(path.join(APP, '.env'));

const { db, nowIso } = await import(path.join(APP, 'server/db.js'));
const { hashPassword, randomId } = await import(path.join(APP, 'server/security.js'));
const { config } = await import(path.join(APP, 'server/config.js'));
const { extensionOf } = await import(path.join(APP, 'server/utils.js'));
const sharp = (await import('sharp')).default;

const EXPORT_FILE = process.argv[2] || '/tmp/zipline-export.json';
const DRY = process.argv.includes('--dry-run');
const CONCURRENCY = 6;

const data = JSON.parse(fs.readFileSync(EXPORT_FILE, 'utf8')).data;
const uploadsDir = config.uploadsDir;
const thumbsDir = config.thumbsDir;

const report = {
  users: [],
  folders: 0,
  files: 0,
  filesSkippedMissing: [],
  filesSkippedExisting: [],
  thumbnails: 0,
  thumbsFailed: 0,
  shortLinks: 0,
  protectedFilesDropped: [],
  bytes: 0,
  errors: [],
};

const owner = db.prepare("SELECT * FROM users WHERE role = 'admin' ORDER BY created_at ASC LIMIT 1").get();
if (!owner) {
  console.error('No administrator exists yet - complete the Nimbus setup wizard first.');
  process.exit(1);
}

console.log(`data dir: ${config.dataDir}`);
console.log(`owner: ${owner.username} (${owner.id})`);

/* ---------------------------------------------------------------- users --- */
const userMap = new Map();
const usedUsernames = new Set(
  db.prepare('SELECT username FROM users').all().map((row) => row.username.toLowerCase()),
);
const existingById = new Map(db.prepare('SELECT * FROM users').all().map((row) => [row.id, row]));

function tempPassword() {
  return crypto.randomBytes(9).toString('base64url');
}

const insertUser = db.prepare(
  `INSERT INTO users (id, username, password_hash, role, status, display_name, quota_bytes,
     max_upload_bytes, file_limit, must_change_password, created_at, updated_at)
   VALUES (?, ?, ?, 'user', 'active', ?, ?, 0, 0, 1, ?, ?)`,
);

for (const zUser of data.users) {
  const username = String(zUser.username);
  if (usedUsernames.has(username.toLowerCase())) {
    // The owner (same username) or an existing account: reuse it.
    const existing =
      existingById.get(zUser.id) ||
      db.prepare('SELECT * FROM users WHERE lower(username) = lower(?)').get(username);
    userMap.set(zUser.id, existing.id);
    report.users.push({ username, id: existing.id, reused: true });
    continue;
  }
  const id = randomId(10);
  const password = tempPassword();
  const quota = zUser.id === 'cmrqusy8l000501p78o0surxh' ? 100_000_000_000 : 0; // Even: 100 GB, rest unlimited
  if (!DRY) {
    insertUser.run(
      id,
      username,
      hashPassword(password),
      zUser.displayName || null,
      quota,
      zUser.createdAt || nowIso(),
      nowIso(),
    );
  }
  usedUsernames.add(username.toLowerCase());
  userMap.set(zUser.id, id);
  report.users.push({ username, id, reused: false, password });
}

/* -------------------------------------------------------------- folders --- */
const folderRows = [];
for (const folder of data.folders) {
  const userId = userMap.get(folder.userId);
  if (!userId) continue;
  folderRows.push({
    id: folder.id,
    user_id: userId,
    name: String(folder.name || 'Folder').slice(0, 80),
    color: 'amber',
    is_public: folder.public ? 1 : 0,
    created_at: folder.createdAt || nowIso(),
  });
}
report.folders = folderRows.length;

const folderOwner = new Map(folderRows.map((row) => [row.id, row.user_id]));
const folderByFile = new Map();
for (const folder of data.folders) {
  for (const fileId of folder.files || []) folderByFile.set(fileId, folder.id);
}

/* ---------------------------------------------------------------- files --- */
const existingNames = new Set(db.prepare('SELECT name FROM files').all().map((row) => row.name));
const existingIds = new Set(db.prepare('SELECT id FROM files').all().map((row) => row.id));
const onDisk = new Set(fs.readdirSync(uploadsDir).filter((name) => !name.startsWith('.')));

const fileRows = [];
const pending = [];

for (const file of data.files) {
  const name = String(file.name);
  if (existingNames.has(name)) {
    report.filesSkippedExisting.push(name);
    continue;
  }
  if (!onDisk.has(name)) {
    report.filesSkippedMissing.push(name);
    continue;
  }
  const source = path.join(uploadsDir, name);
  let size = Number(file.size) || 0;
  try {
    size = fs.statSync(source).size;
  } catch {
    report.filesSkippedMissing.push(name);
    continue;
  }

  let id = randomId(10);
  while (existingIds.has(id)) id = randomId(10);
  existingIds.add(id);

  const mime = String(file.type || 'application/octet-stream');
  const folderId = file.folderId || folderByFile.get(file.id) || null;
  const ownerId = userMap.get(file.userId);
  if (!ownerId) {
    report.filesSkippedMissing.push(name);
    continue;
  }
  const validFolder =
    folderId && folderOwner.get(folderId) === ownerId ? folderId : null;

  const row = {
    id,
    user_id: ownerId,
    name,
    original_name: String(file.originalName || name).slice(0, 180),
    ext: extensionOf(name),
    mime,
    size,
    width: null,
    height: null,
    path: source,
    thumbnail: null,
    created_at: file.createdAt || nowIso(),
    expires_at: null,
    max_views: Number(file.maxViews) || 0,
    views: Number(file.views) || 0,
    password_hash: null,
    protected: 0,
    removed_gps: 0,
    folder_id: validFolder,
    upload_ip: null,
    upload_user_agent: null,
    uploaded_public: 0,
  };

  if (file.password) report.protectedFilesDropped.push(name);
  fileRows.push(row);
  if (mime.startsWith('image/') || mime === 'image/svg+xml') pending.push(row);
  report.bytes += size;
}

console.log(`files to import: ${fileRows.length} (${(report.bytes / 1e9).toFixed(2)} GB)`);
console.log(`missing on disk: ${report.filesSkippedMissing.length}`);

/* ----------------------------------------------------------- thumbnails --- */
if (!DRY) {
  fs.mkdirSync(thumbsDir, { recursive: true });
  let done = 0;
  const total = pending.length;
  const queue = [...pending];

  async function worker() {
    for (;;) {
      const row = queue.shift();
      if (!row) return;
      const out = path.join(thumbsDir, `${row.id}.webp`);
      try {
        const meta = await sharp(row.path, { limitInputPixels: 64_000_000, sequentialRead: true })
          .rotate()
          .resize({ width: 900, height: 900, fit: 'inside', withoutEnlargement: true })
          .webp({ quality: 80 })
          .toFile(out);
        row.thumbnail = out;
        row.width = meta.width || null;
        row.height = meta.height || null;
        report.thumbnails += 1;
      } catch (error) {
        report.thumbsFailed += 1;
        report.errors.push(`thumb ${row.name}: ${error.message}`);
        try {
          fs.rmSync(out, { force: true });
        } catch {}
      }
      done += 1;
      if (done % 200 === 0) console.log(`  thumbnails ${done}/${total}`);
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  console.log(`thumbnails done: ${report.thumbnails}, failed: ${report.thumbsFailed}`);
}

/* ------------------------------------------------------------- shortlinks -- */
const linkRows = [];
for (const url of data.urls) {
  const userId = userMap.get(url.userId);
  if (!userId || !url.enabled) continue;
  const codes = [String(url.code)];
  if (url.vanity && String(url.vanity) !== String(url.code)) codes.push(String(url.vanity));
  for (const code of codes) {
    if (db.prepare('SELECT 1 FROM short_links WHERE code = ?').get(code)) continue;
    linkRows.push({
      id: randomId(10),
      code,
      url: String(url.destination),
      user_id: userId,
      created_at: url.createdAt || nowIso(),
      clicks: Number(url.views) || 0,
    });
  }
}
report.shortLinks = linkRows.length;

/* ----------------------------------------------------------------- write --- */
if (!DRY) {
  const insertFolder = db.prepare(
    `INSERT INTO folders (id, user_id, name, color, is_public, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const insertFile = db.prepare(
    `INSERT INTO files (id, user_id, name, original_name, ext, mime, size, width, height,
       path, thumbnail, created_at, expires_at, max_views, views, password_hash, protected,
       removed_gps, folder_id, upload_ip, upload_user_agent, uploaded_public)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertLink = db.prepare(
    `INSERT INTO short_links (id, code, url, user_id, created_at, clicks)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const folder of folderRows) {
      insertFolder.run(
        folder.id,
        folder.user_id,
        folder.name,
        folder.color,
        folder.is_public,
        folder.created_at,
      );
    }
    for (const row of fileRows) {
      insertFile.run(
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
      );
    }
    for (const link of linkRows) {
      insertLink.run(link.id, link.code, link.url, link.user_id, link.created_at, link.clicks);
    }

    const settings = {
      site_name: 'Nimbus',
      site_url: 'https://share.example.com',
      max_users: '100',
      default_quota_bytes: '0',
      default_max_upload_bytes: '10737418240',
      default_file_limit: '100000',
      public_uploads: '0',
      preview_pages: '1',
      invites_enabled: '1',
      lockdown: '0',
      chunk_size_bytes: '26214400',
      blocked_file_types: '',
      caddy_mode: 'external',
      backups_enabled: '1',
      backups_interval_hours: '24',
      backups_retention: '7',
      updates_enabled: '0',
    };
    const setSetting = db.prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    );
    for (const [key, value] of Object.entries(settings)) {
      setSetting.run(key, String(value), nowIso());
    }
    db.prepare("UPDATE users SET quota_bytes = 0 WHERE username = ?").run(owner.username);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    console.error('import failed, rolled back:', error);
    process.exit(1);
  }
  report.files = fileRows.length;
}

report.thumbnailsFailedSample = report.errors.slice(0, 20);

// The report contains temporary plaintext passwords: never write it to a
// predictable /tmp path. Use a private 0700 directory and a 0600 exclusive file.
const reportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nimbus-import-'));
fs.chmodSync(reportDir, 0o700);
const reportPath = path.join(reportDir, 'report.json');
fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), { flag: 'wx', mode: 0o600 });
fs.chmodSync(reportPath, 0o600);
console.log('\n=== import report ===');
console.log(
  JSON.stringify(
    { ...report, errors: undefined, thumbnailsFailedSample: report.errors.slice(0, 10) },
    null,
    2,
  ),
);
console.log(`\nreport written to ${reportPath}`);
if (report.users.some((user) => user.password)) {
  console.log(
    'The report contains temporary passwords. Distribute them, then delete it:\n' +
      `  shred -u ${JSON.stringify(reportPath)} && rmdir ${JSON.stringify(reportDir)}`,
  );
} else {
  console.log(`Delete it when you are done with it:\n  rm -rf ${JSON.stringify(reportDir)}`);
}
