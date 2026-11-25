import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { config } from './config.js';
import { logger } from './logger.js';

/**
 * Poster frames for videos and first-page previews for PDFs.
 *
 * Both are produced as WebP files in the thumbnails directory using the same
 * `<file id>.webp` convention as images, so the existing `/t/:name` route,
 * serialization and gallery code pick them up without special cases.
 *
 * The external tools are optional: when ffmpeg or Ghostscript is missing the
 * helper logs once and returns an empty result, leaving the file icon fallback.
 */

const TOOL_TIMEOUT_MS = 30_000;
const MAX_INPUT_PIXELS = 64_000_000;
const SCALE_FILTER =
  "scale='min(900,iw)':'min(900,ih)':force_original_aspect_ratio=decrease";

const VIDEO_EXTENSIONS = new Set([
  'mp4', 'm4v', 'webm', 'mov', 'mkv', 'avi', 'ogv', 'mpg', 'mpeg', '3gp', 'ts',
]);

const warnedTools = new Set();

// Bound how many ffmpeg/Ghostscript/sharp preview jobs run at once. Parallel
// uploads otherwise spawn unbounded external processes and can exhaust CPU or
// memory on small hosts.
const MAX_CONCURRENT_JOBS = 2;
let activeJobs = 0;
const queuedJobs = [];

export function withMediaSlot(task) {
  return new Promise((resolve, reject) => {
    const run = () => {
      activeJobs += 1;
      Promise.resolve()
        .then(task)
        .then(resolve, reject)
        .finally(() => {
          activeJobs -= 1;
          const next = queuedJobs.shift();
          if (next) next();
        });
    };
    if (activeJobs < MAX_CONCURRENT_JOBS) run();
    else queuedJobs.push(run);
  });
}


function emptyDetails() {
  return { width: null, height: null, thumbnail: null, removedGps: 0 };
}

function runTool(binary, args, timeout = TOOL_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    execFile(binary, args, { timeout, maxBuffer: 2 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        error.stderr = String(stderr || '').slice(-500);
        reject(error);
        return;
      }
      resolve(String(stdout || ''));
    });
  });
}

function warnMissingTool(tool, error) {
  if (warnedTools.has(tool)) return;
  warnedTools.add(tool);
  logger.warn(`${tool} is not installed; skipping ${tool === 'ffmpeg' ? 'video' : 'PDF'} thumbnails`, {
    error: error.message,
  }, 'thumbnails');
}

function isMissingTool(error) {
  return error?.code === 'ENOENT';
}

/** Which generated preview a file type supports, if any. */
export function previewKind(mime, ext) {
  const type = String(mime || '').toLowerCase();
  const extension = String(ext || '').toLowerCase().replace(/^\./, '');
  if (type.startsWith('video/') || VIDEO_EXTENSIONS.has(extension)) return 'video';
  if (type === 'application/pdf' || extension === 'pdf') return 'pdf';
  return null;
}

async function toThumb(framePath, thumbPath) {
  const meta = await sharp(framePath, { limitInputPixels: MAX_INPUT_PIXELS, sequentialRead: true })
    .resize({ width: 900, height: 900, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 80 })
    .toFile(thumbPath);
  return meta;
}

/** Grab a representative frame (about one second in, falling back to the start). */
export function videoDetails(filePath, id) {
  return withMediaSlot(() => generateVideoDetails(filePath, id));
}

async function generateVideoDetails(filePath, id) {
  const result = emptyDetails();
  const framePath = path.join(config.tmpDir, `${id}-frame.png`);
  const thumbPath = path.join(config.thumbsDir, `${id}.webp`);
  try {
    const probe = await runTool('ffprobe', [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height',
      '-of', 'csv=p=0:s=x',
      filePath,
    ]).catch(() => '');
    const dimensions = probe.match(/(\d+)x(\d+)/);
    if (dimensions) {
      result.width = Number(dimensions[1]);
      result.height = Number(dimensions[2]);
    }

    let captured = false;
    for (const seek of ['1', '0']) {
      try {
        await runTool('ffmpeg', [
          '-hide_banner', '-loglevel', 'error', '-nostdin',
          '-ss', seek,
          '-i', filePath,
          '-frames:v', '1', '-an', '-sn',
          '-vf', SCALE_FILTER,
          '-y', framePath,
        ]);
        await fsp.access(framePath);
        captured = true;
        break;
      } catch (error) {
        await fsp.rm(framePath, { force: true });
        if (isMissingTool(error)) throw error;
        if (seek === '0') throw error;
      }
    }
    if (!captured) return result;

    await toThumb(framePath, thumbPath);
    result.thumbnail = thumbPath;
  } catch (error) {
    if (isMissingTool(error)) warnMissingTool('ffmpeg', error);
    else logger.debug('video thumbnail skipped', { error: error.message }, 'thumbnails');
    await fsp.rm(thumbPath, { force: true });
  } finally {
    await fsp.rm(framePath, { force: true });
  }
  return result;
}

/** Render page one with Ghostscript, trim the page margins, then rasterize to WebP. */
export function pdfDetails(filePath, id) {
  return withMediaSlot(() => generatePdfDetails(filePath, id));
}

async function generatePdfDetails(filePath, id) {
  const result = emptyDetails();
  const pagePath = path.join(config.tmpDir, `${id}-page.png`);
  const thumbPath = path.join(config.thumbsDir, `${id}.webp`);
  // Ghostscript's SAFER mode only reads files with known extensions, so an
  // imported PDF stored without one is rendered from a temporary `.pdf` copy.
  const needsCopy = path.extname(filePath).toLowerCase() !== '.pdf';
  const sourcePath = needsCopy ? path.join(config.tmpDir, `${id}-src.pdf`) : filePath;
  try {
    if (needsCopy) await fsp.copyFile(filePath, sourcePath);
    await runTool('gs', [
      '-q', '-dSAFER', '-dBATCH', '-dNOPAUSE',
      '-sDEVICE=png16m',
      '-dTextAlphaBits=4', '-dGraphicsAlphaBits=4',
      '-r96', '-g1200x1600', '-dPDFFitPage',
      '-dFirstPage=1', '-dLastPage=1',
      `-sOutputFile=${pagePath}`,
      sourcePath,
    ]);

    let source = pagePath;
    try {
      // White page margins from -dPDFFitPage would leave big empty bands.
      const trimmed = await sharp(pagePath, { limitInputPixels: MAX_INPUT_PIXELS })
        .trim({ threshold: 14 })
        .png()
        .toBuffer();
      if (trimmed.length) source = trimmed;
    } catch {
      // Fully blank page or unusual colour space: keep the untrimmed render.
    }

    await toThumb(source, thumbPath);
    result.thumbnail = thumbPath;
  } catch (error) {
    if (isMissingTool(error)) warnMissingTool('gs', error);
    else logger.debug('pdf thumbnail skipped', { error: error.message }, 'thumbnails');
    await fsp.rm(thumbPath, { force: true });
  } finally {
    await fsp.rm(pagePath, { force: true });
    if (needsCopy) await fsp.rm(sourcePath, { force: true });
  }
  return result;
}
