import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { config } from './config.js';

/**
 * Optional preview frames — ShareX-style borders for a file's preview page.
 *
 * A file can either use a short block of CSS declarations (applied to the
 * preview <figure>) or an uploaded border image used as a CSS `border-image`
 * so corners and edges keep their shape at any size.
 *
 * Default is no frame: `frame_mode` stays NULL and previews render exactly as
 * before. The setting is per file and can be changed at any time.
 */

export const FRAME_MODES = new Set(['none', 'css', 'image']);
export const FRAME_CSS_LIMIT = 2000;
export const FRAME_IMAGE_LIMIT = 8 * 1024 * 1024;

export function reject(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}

/**
 * Custom frames are declaration lists only: selectors, at-rules and braces are
 * rejected so a file owner can restyle their frame but never the page around it.
 */
export function sanitizeFrameCss(value) {
  const css = String(value || '').replace(/\r\n/g, '\n').trim();
  if (!css) return '';
  if (css.length > FRAME_CSS_LIMIT) {
    throw reject(`custom CSS is limited to ${FRAME_CSS_LIMIT} characters`);
  }
  if (/[{}<>@`]/.test(css)) {
    throw reject('custom CSS must be declarations only — no selectors, braces, or at-rules');
  }
  if (/expression\s*\(|javascript:|behaviou?r\s*:/i.test(css)) {
    throw reject('custom CSS contains a disallowed value');
  }
  return css;
}

function clampInteger(value, min, max, fallback) {
  const parsed = Math.round(Number(value));
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

/** Validate a frame payload coming from the API. */
export function normalizeFrame(input) {
  if (input == null) return { mode: 'none', css: '', slice: 22, width: 18 };
  if (typeof input !== 'object') throw reject('frame must be an object');
  const mode = String(input.mode || 'none').toLowerCase();
  if (!FRAME_MODES.has(mode)) throw reject('frame mode must be none, css, or image');
  return {
    mode,
    css: sanitizeFrameCss(input.css),
    slice: clampInteger(input.slice, 1, 50, 22),
    width: clampInteger(input.width, 1, 200, 18),
  };
}

/** Resolve the stored frame for a file row, or null when it is off. */
export function frameForFile(file) {
  if (!file) return null;
  if (file.frame_mode === 'css' && file.frame_css) {
    return {
      mode: 'css',
      css: file.frame_css,
      slice: Number(file.frame_slice ?? 22),
      width: Number(file.frame_width ?? 18),
      imageUrl: null,
    };
  }
  if (file.frame_mode === 'image' && file.frame_image) {
    return {
      mode: 'image',
      css: '',
      slice: Number(file.frame_slice ?? 22),
      width: Number(file.frame_width ?? 18),
      imageUrl: `/fr/${encodeURIComponent(file.name)}?v=${path.basename(file.frame_image, '.webp').split('-').pop()}`,
    };
  }
  return null;
}

/**
 * CSS applied to the preview page's <figure class="framed">. The declarations
 * are already validated, so they can be written into an inline style block.
 */
export function framePreviewCss(file) {
  const frame = frameForFile(file);
  if (!frame) return null;
  if (frame.mode === 'css') return frame.css;
  const url = frame.imageUrl.replace(/"/g, '%22');
  return [
    `border:${frame.width}px solid transparent`,
    `border-image:url("${url}") ${frame.slice}% / ${frame.width}px stretch`,
    'background:transparent',
  ].join(';');
}

/** Store an uploaded border image (transparency preserved) as WebP. */
export async function saveFrameImage(file, buffer) {
  const meta = await sharp(buffer, { limitInputPixels: 32_000_000 }).metadata();
  const format = String(meta.format || '');
  if (!['png', 'webp', 'jpeg'].includes(format)) {
    throw reject('border images must be PNG, WebP, or JPEG', 415);
  }
  const target = path.join(config.framesDir, `${file.id}-${crypto.randomBytes(4).toString('hex')}.webp`);
  await sharp(buffer, { limitInputPixels: 32_000_000 })
    .resize({ width: 2400, height: 2400, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 92, alphaQuality: 100 })
    .toFile(target);
  return target;
}

export async function removeFrameImageFile(filePath) {
  if (!filePath) return;
  await fsp.rm(filePath, { force: true });
}
