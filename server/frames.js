import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { config } from './config.js';

/**
 * Optional per-file preview customization — the "share page" look.
 *
 * Three independent pieces, all off by default:
 *   - a frame around the media: CSS declarations or an uploaded border image
 *     used as CSS `border-image` (corners keep their shape at any size);
 *   - page styling: CSS declarations applied to <body> (background, text,
 *     accent, fonts) so the whole preview page can change mood;
 *   - a plain-text description shown under the media.
 *
 * Everything is validated on write: CSS must be declarations only (no
 * selectors, braces, at-rules or angle brackets), so a file owner can restyle
 * their own preview but never the surrounding site chrome.
 */

export const FRAME_MODES = new Set(['none', 'css', 'image']);
export const FRAME_CSS_LIMIT = 2000;
export const PAGE_CSS_LIMIT = 1200;
export const CAPTION_LIMIT = 500;
export const FRAME_IMAGE_LIMIT = 8 * 1024 * 1024;

export function reject(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}

/**
 * Custom CSS is a declaration list only: selectors, at-rules and braces are
 * rejected so a file owner can restyle their frame/page but never escape it.
 */
export function sanitizeDeclarations(value, limit = FRAME_CSS_LIMIT) {
  const css = String(value || '').replace(/\r\n/g, '\n').trim();
  if (!css) return '';
  if (css.length > limit) {
    throw reject(`custom CSS is limited to ${limit} characters`);
  }
  if (/[{}<>@`]/.test(css)) {
    throw reject('custom CSS must be declarations only — no selectors, braces, or at-rules');
  }
  if (/expression\s*\(|javascript:|behaviou?r\s*:/i.test(css)) {
    throw reject('custom CSS contains a disallowed value');
  }
  return css;
}

export function sanitizeFrameCss(value) {
  return sanitizeDeclarations(value, FRAME_CSS_LIMIT);
}

export function sanitizePageCss(value) {
  return sanitizeDeclarations(value, PAGE_CSS_LIMIT);
}

/** Descriptions are plain text: control characters stripped, newlines kept. */
export function sanitizeCaption(value) {
  const caption = String(value || '')
    .replace(/\r\n/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim();
  if (caption.length > CAPTION_LIMIT) {
    throw reject(`descriptions are limited to ${CAPTION_LIMIT} characters`);
  }
  return caption;
}

function clampInteger(value, min, max, fallback) {
  const parsed = Math.round(Number(value));
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

/** Validate a preview payload coming from the API. */
export function normalizeFrame(input) {
  if (input == null) {
    return { mode: 'none', css: '', slice: 22, width: 18, pageCss: '', caption: '' };
  }
  if (typeof input !== 'object') throw reject('frame must be an object');
  const mode = String(input.mode || 'none').toLowerCase();
  if (!FRAME_MODES.has(mode)) throw reject('frame mode must be none, css, or image');
  return {
    mode,
    css: sanitizeFrameCss(input.css),
    slice: clampInteger(input.slice, 1, 50, 22),
    width: clampInteger(input.width, 1, 200, 18),
    pageCss: sanitizePageCss(input.pageCss),
    caption: sanitizeCaption(input.caption),
  };
}

/**
 * Resolve the stored preview customization for a file row. Returns null when
 * nothing is set, so previews render exactly as they did before the feature.
 */
export function frameForFile(file) {
  if (!file) return null;
  const mode =
    file.frame_mode === 'image' && file.frame_image
      ? 'image'
      : file.frame_mode === 'css' && file.frame_css
        ? 'css'
        : null;
  const pageCss = file.page_css || '';
  const caption = file.page_caption || '';
  if (!mode && !pageCss && !caption) return null;
  return {
    mode,
    css: mode === 'css' ? file.frame_css : '',
    slice: Number(file.frame_slice ?? 22),
    width: Number(file.frame_width ?? 18),
    imageUrl:
      mode === 'image'
        ? `/fr/${encodeURIComponent(file.name)}?v=${path.basename(file.frame_image, '.webp').split('-').pop()}`
        : null,
    pageCss,
    caption,
  };
}

/**
 * CSS applied to the preview page's <figure class="framed">. The declarations
 * are already validated, so they can be written into an inline style block.
 */
export function framePreviewCss(file) {
  const frame = frameForFile(file);
  if (!frame || !frame.mode) return null;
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
