import { isIP } from 'node:net';
import { db, getSetting, nowIso } from './db.js';
import { logger } from './logger.js';

const CACHE_TTL_MS = 5_000;
let cache = { at: 0, bans: [] };

export function normalizeIp(value) {
  let ip = String(value || '').trim();
  if (!ip) return '';
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
  const zone = ip.indexOf('%');
  if (zone >= 0) ip = ip.slice(0, zone);
  if (/^::ffff:/i.test(ip)) {
    const mapped = ip.slice(7);
    if (isIP(mapped) === 4) ip = mapped;
  }
  return ip.toLowerCase();
}

export function isLoopbackIp(value) {
  const ip = normalizeIp(value);
  return ip === '127.0.0.1' || ip === '::1' || ip === '0:0:0:0:0:0:0:1';
}

function ipv4ToBigInt(ip) {
  return ip
    .split('.')
    .reduce((acc, part) => (acc << 8n) + BigInt(Number(part)), 0n);
}

function ipv6ToBigInt(ip) {
  let full = ip;
  if (full.includes('.')) {
    const lastColon = full.lastIndexOf(':');
    const parts = full
      .slice(lastColon + 1)
      .split('.')
      .map((part) => Number(part));
    full = `${full.slice(0, lastColon + 1)}${((parts[0] << 8) | parts[1]).toString(16)}:${(
      (parts[2] << 8) |
      parts[3]
    ).toString(16)}`;
  }
  const hasShort = full.includes('::');
  const [head, tail = ''] = hasShort ? full.split('::') : [full, ''];
  const headParts = head ? head.split(':') : [];
  const tailParts = tail ? tail.split(':') : [];
  const missing = hasShort ? 8 - headParts.length - tailParts.length : 0;
  const groups = [...headParts, ...Array(Math.max(0, missing)).fill('0'), ...tailParts];
  let value = 0n;
  for (const group of groups) value = (value << 16n) + BigInt(parseInt(group || '0', 16));
  return value;
}

function ipToBigInt(ip, family) {
  return family === 4 ? ipv4ToBigInt(ip) : ipv6ToBigInt(ip);
}

/**
 * Accepts a plain IPv4/IPv6 address or a CIDR range. Returns a normalized
 * target plus the parsed network, or null when the value is not valid.
 */
export function parseBanTarget(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const segments = raw.split('/');
  if (segments.length > 2) return null;
  const ip = normalizeIp(segments[0]);
  const family = isIP(ip);
  if (!family) return null;
  const bits = family === 4 ? 32 : 128;
  let prefix = bits;
  if (segments.length === 2) {
    if (!/^\d{1,3}$/.test(segments[1])) return null;
    prefix = Number(segments[1]);
    if (prefix < 0 || prefix > bits) return null;
  }
  const target = segments.length === 2 ? `${ip}/${prefix}` : ip;
  return { ip, family, prefix, target, value: ipToBigInt(ip, family) };
}

function targetNet(target) {
  return parseBanTarget(target);
}

function ipMatchesNet(ip, net) {
  const normalized = normalizeIp(ip);
  const family = isIP(normalized);
  if (!family || family !== net.family) return false;
  const value = ipToBigInt(normalized, family);
  const shift = BigInt((family === 4 ? 32 : 128) - net.prefix);
  return (value >> shift) === (net.value >> shift);
}

export function ipMatchesTarget(ip, target) {
  const net = targetNet(target);
  if (!net) return false;
  return ipMatchesNet(ip, net);
}

function loadActiveBans(force = false) {
  if (!force && Date.now() - cache.at < CACHE_TTL_MS) return cache.bans;
  const rows = db
    .prepare(
      `SELECT * FROM ip_bans
       WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
       ORDER BY created_at DESC`,
    )
    .all(nowIso());
  cache = {
    at: Date.now(),
    bans: rows
      .map((row) => ({ ...row, net: targetNet(row.target) }))
      .filter((row) => row.net),
  };
  return cache.bans;
}

export function invalidateIpBanCache() {
  cache = { at: 0, bans: [] };
}

export function activeIpBans() {
  return loadActiveBans();
}

export function findActiveBan(ip) {
  const normalized = normalizeIp(ip);
  if (!normalized) return null;
  return loadActiveBans().find((row) => ipMatchesNet(normalized, row.net)) || null;
}

export function ipBanMiddleware(req, res, next) {
  try {
    const ip = normalizeIp(req.ip || req.socket?.remoteAddress || '');
    if (!ip) {
      next();
      return;
    }
    const ban = findActiveBan(ip);
    if (!ban) {
      next();
      return;
    }
    logger.warn(
      'blocked request from banned IP',
      { ip, path: req.path, method: req.method, banId: ban.id },
      'security',
    );
    if (req.path.startsWith('/api/')) {
      res.status(403).json({ error: 'your IP address has been banned from this instance' });
      return;
    }
    const siteName = String(getSetting('site_name', 'Nimbus') || 'Nimbus')
      .replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
    res
      .status(403)
      .type('html')
      .send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Access denied · ${siteName}</title>
<style>body{margin:0;min-height:100dvh;background:#101014;color:#f2f2f4;font-family:ui-sans-serif,system-ui;display:grid;place-items:center;padding:24px}main{max-width:420px;text-align:center}b{color:#e9a24b}p{color:#9da2ad;line-height:1.6;font-size:14px}</style>
</head><body><main><h1>Access denied</h1><p>Your IP address has been banned from this instance.</p><p><b>${siteName}</b></p></main></body></html>`);
  } catch (error) {
    logger.warn('IP ban check failed', { error: error.message }, 'security');
    next();
  }
}
