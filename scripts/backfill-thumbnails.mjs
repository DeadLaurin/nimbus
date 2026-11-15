#!/usr/bin/env node
/**
 * Generate missing video poster frames and PDF first-page previews.
 *
 * Useful for files that were imported in bulk (scripts/import-zipline.mjs), or
 * that were uploaded before media thumbnails existed. Images are left alone —
 * they already have WebP thumbnails.
 *
 * Requires ffmpeg/ffprobe for videos and Ghostscript (`gs`) for PDFs.
 *
 * Usage:
 *   node scripts/backfill-thumbnails.mjs [--dry-run] [--limit 50] [--force]
 *                                        [--kind video|pdf]
 *
 *   --dry-run   only report what would be generated
 *   --limit N   stop after N files
 *   --force     regenerate thumbnails that already exist
 *   --kind      restrict to video or pdf
 */
import fs from 'node:fs';
import path from 'node:path';

const APP = path.resolve(import.meta.dirname, '..');
process.loadEnvFile(path.join(APP, '.env'));

const { db } = await import(path.join(APP, 'server/db.js'));
const { previewKind, pdfDetails, videoDetails } = await import(
  path.join(APP, 'server/thumbnails.js')
);

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const force = args.includes('--force');
const kindArg = args.indexOf('--kind');
const onlyKind = kindArg >= 0 ? String(args[kindArg + 1] || '').toLowerCase() : '';
const limitArg = args.indexOf('--limit');
const limit = limitArg >= 0 ? Math.max(0, Number(args[limitArg + 1]) || 0) : 0;

if (onlyKind && !['video', 'pdf'].includes(onlyKind)) {
  console.error('--kind must be "video" or "pdf"');
  process.exit(2);
}

const rows = db
  .prepare(
    `SELECT id, name, ext, mime, path, thumbnail
       FROM files
      WHERE mime LIKE 'video/%' OR lower(ext) = 'pdf' OR mime = 'application/pdf'
      ORDER BY created_at DESC`,
  )
  .all()
  .filter((row) => {
    const kind = previewKind(row.mime, row.ext);
    if (!kind) return false;
    if (onlyKind && kind !== onlyKind) return false;
    if (force) return true;
    return !row.thumbnail || !fs.existsSync(row.thumbnail);
  });

const queue = limit > 0 ? rows.slice(0, limit) : rows;
console.log(
  `media files: ${rows.length} need thumbnails${limit ? `, processing ${queue.length}` : ''}${dryRun ? ' (dry run)' : ''}`,
);

const report = { generated: 0, failed: 0, missing: 0, skipped: 0 };

for (const [index, row] of queue.entries()) {
  const kind = previewKind(row.mime, row.ext);
  const label = `${index + 1}/${queue.length} ${kind} ${row.name}`;
  if (!fs.existsSync(row.path)) {
    report.missing += 1;
    console.log(`${label} — missing on disk`);
    continue;
  }
  if (dryRun) {
    console.log(`${label} — would generate`);
    report.generated += 1;
    continue;
  }
  try {
    const details = kind === 'video' ? await videoDetails(row.path, row.id) : await pdfDetails(row.path, row.id);
    if (!details.thumbnail) {
      report.skipped += 1;
      console.log(`${label} — no thumbnail produced`);
      continue;
    }
    db.prepare(
      `UPDATE files
          SET thumbnail = ?,
              width = COALESCE(?, width),
              height = COALESCE(?, height)
        WHERE id = ?`,
    ).run(details.thumbnail, details.width, details.height, row.id);
    report.generated += 1;
    console.log(`${label} — ok`);
  } catch (error) {
    report.failed += 1;
    console.log(`${label} — failed: ${error.message}`);
  }
}

console.log(
  `done: ${report.generated} generated, ${report.skipped} skipped, ${report.failed} failed, ${report.missing} missing`,
);
