import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import express from 'express';
import { config } from './config.js';
import { db, getSetting, nowIso } from './db.js';
import { apiRouter } from './api.js';
import { adminRouter } from './admin.js';
import { auditRequest } from './audit.js';
import { inviteAdminRouter, invitePublicRouter } from './invites.js';
import { profileRouter } from './profile.js';
import { backupRouter, startBackupScheduler } from './backups.js';
import { caddyRouter, ensureCaddyOnBoot } from './caddy.js';
import { reconcileUpdateJob, updateRouter, startUpdateScheduler } from './updater.js';
import { attachAuth, authRouter, cleanupAuthChallenges } from './auth.js';
import { setupRouter } from './setup.js';
import { logger, requestLogger } from './logger.js';
import { ipBanMiddleware } from './ipbans.js';
import {
  cleanupUploadRateLimits,
  deleteFileRecord,
  fileRouter,
  uploadRouter,
} from './uploads.js';

const app = express();

app.disable('x-powered-by');

// Reverse-proxy hops we trust to set X-Forwarded-For. Express resolves upstream
// addresses right-to-left, so both Nginx Proxy Manager and Cloudflare's edge must
// be trusted for `req.ip` to reach the real client.
const CLOUDFLARE_RANGES = [
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22',
  '141.101.64.0/18', '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20',
  '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13',
  '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
  '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32',
  '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32',
];
const trustCloudflare = ['1', 'true'].includes(
  String(process.env.NIMBUS_TRUST_CLOUDFLARE || '').toLowerCase(),
);
const trustedProxies = [
  'loopback',
  ...String(process.env.NIMBUS_TRUSTED_PROXIES || '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean),
  ...(trustCloudflare ? CLOUDFLARE_RANGES : []),
];
app.set('trust proxy', trustedProxies);

// With Cloudflare trust disabled we still normalise a local reverse proxy's
// `X-Forwarded-For` chain by dropping trailing Cloudflare hops. Direct internet
// clients never connect from loopback, so this preserves real client addresses
// behind a same-host proxy without blanket-trusting Cloudflare ranges globally.
const cloudflareBlocks = new net.BlockList();
for (const range of CLOUDFLARE_RANGES) {
  const [address, prefix] = range.split('/');
  cloudflareBlocks.addSubnet(
    address,
    Number(prefix),
    net.isIPv6(address) ? 'ipv6' : 'ipv4',
  );
}

function isLoopbackPeer(address) {
  const value = String(address || '').replace(/^::ffff:/i, '');
  return value === '::1' || value.startsWith('127.');
}

function isCloudflareHop(address) {
  const value = String(address || '').trim().replace(/^::ffff:/i, '');
  const family = net.isIP(value);
  if (!family) return false;
  return cloudflareBlocks.check(value, family === 6 ? 'ipv6' : 'ipv4');
}

if (!trustCloudflare) {
  app.use((req, _res, next) => {
    if (!isLoopbackPeer(req.socket?.remoteAddress)) {
      next();
      return;
    }
    const forwarded = String(req.headers['x-forwarded-for'] || '');
    if (!forwarded) {
      next();
      return;
    }
    const hops = forwarded
      .split(',')
      .map((hop) => hop.trim())
      .filter(Boolean);
    if (!hops.length || !isCloudflareHop(hops[hops.length - 1])) {
      next();
      return;
    }
    while (hops.length && isCloudflareHop(hops[hops.length - 1])) hops.pop();
    if (hops.length) req.headers['x-forwarded-for'] = hops.join(', ');
    else delete req.headers['x-forwarded-for'];
    next();
  });
}

app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false, limit: '128kb' }));
app.use(['/api/auth', '/api/setup', '/api/invites'], (req, res, next) => {
  if (req.path === '/demo' || req.method === 'DELETE' || ['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    next();
    return;
  }
  if (!req.is('application/json')) {
    res.status(415).json({ error: 'this endpoint requires application/json' });
    return;
  }
  next();
});
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive, nosnippet');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});
app.use(attachAuth);
app.use(requestLogger);
// Cache-bust authenticated API responses so a quarantine or permission change
// is never masked by a browser or intermediary cache.
app.use('/api', (req, res, next) => {
  if (req.user) res.setHeader('Cache-Control', 'no-store');
  next();
});
// CSRF defence-in-depth for cookie-authenticated mutations. Non-browser clients
// (curl, ShareX, tests) that send neither Origin nor Sec-Fetch-Site are allowed.
app.use('/api', (req, res, next) => {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    next();
    return;
  }
  if (req.headers.authorization) {
    next();
    return;
  }
  const cookieHeader = String(req.headers.cookie || '');
  const hasSessionCookie = cookieHeader
    .split(';')
    .some((part) => part.trim().startsWith(`${config.sessionCookie}=`));
  if (!hasSessionCookie) {
    next();
    return;
  }
  const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  const origin = String(req.headers.origin || '').trim();
  if (!site && !origin) {
    next();
    return;
  }
  if (site && !['same-origin', 'none'].includes(site)) {
    res.status(403).json({ error: 'cross-site request blocked' });
    return;
  }
  if (origin) {
    let originHost = '';
    try {
      originHost = new URL(origin).host;
    } catch {
      res.status(403).json({ error: 'cross-site request blocked' });
      return;
    }
    const expectedHosts = new Set();
    if (config.publicUrl) {
      try {
        expectedHosts.add(new URL(config.publicUrl).host);
      } catch {
        // Ignore a malformed PUBLIC_URL; request host still applies.
      }
    }
    if (req.headers.host) expectedHosts.add(String(req.headers.host));
    if (!originHost || !expectedHosts.has(originHost)) {
      res.status(403).json({ error: 'cross-site request blocked' });
      return;
    }
  }
  next();
});
app.use(ipBanMiddleware);
app.use(auditRequest);
app.use((req, res, next) => {
  if (req.secure || req.headers['x-forwarded-proto'] === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  if (req.accepts('html')) {
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self'; font-src 'self'; connect-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'; form-action 'self'",
    );
  }
  next();
});
app.use((req, res, next) => {
  const requestPath = req.path.toLowerCase();
  if (req.user?.must_change_password && requestPath.startsWith('/api/')) {
    const allowed = ['/api/auth/password', '/api/auth/me', '/api/auth/logout', '/api/bootstrap'];
    if (!allowed.includes(requestPath) && !requestPath.startsWith('/api/public/')) {
      res.status(428).json({ error: 'you must change your password before continuing' });
      return;
    }
  }
  next();
});

app.use('/api/setup', setupRouter);
app.use('/api/invites', invitePublicRouter);
app.use('/api', profileRouter);
app.use('/api/admin/invites', inviteAdminRouter);
app.use('/api/admin/backups', backupRouter);
app.use('/api/admin/caddy', caddyRouter);
app.use('/api/admin/update', updateRouter);
app.use('/api/admin', adminRouter);
app.use('/api/auth', authRouter);
app.use('/api', uploadRouter);
app.use('/api', apiRouter);
app.use(fileRouter);

app.get('/s/:code', (req, res) => {
  if (getSetting('lockdown') === '1' && req.user?.role !== 'admin') {
    res.status(503).type('text/plain').send('Lockdown active');
    return;
  }
  const row = db
    .prepare('SELECT * FROM short_links WHERE code = ?')
    .get(String(req.params.code));
  if (row && (row.active === 0 || (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) || (row.max_clicks > 0 && Number(row.clicks) >= Number(row.max_clicks)))) {
    res.status(410).type('html').send(`<!doctype html><html><head><meta charset="utf-8"><title>Link unavailable · Nimbus</title><style>body{background:#101014;color:#f2f2f4;font-family:ui-sans-serif,system-ui;display:grid;place-items:center;min-height:100dvh;margin:0}main{text-align:center;padding:32px}b{color:#e9a24b}</style></head><body><main><h1>Link unavailable</h1><p>This short link is disabled, expired, or has reached its click limit.</p><p><b>Nimbus</b></p></main></body></html>`);
    return;
  }
  if (!row) {
    res
      .status(404)
      .type('html')
      .send(`<!doctype html><html><head><meta charset="utf-8"><title>Link not found · Nimbus</title>
      <style>body{background:#101014;color:#f2f2f4;font-family:ui-sans-serif,system-ui;display:grid;place-items:center;min-height:100dvh;margin:0}main{text-align:center;padding:32px}b{color:#e9a24b}</style>
      </head><body><main><h1>Link not found</h1><p>This short link does not exist or was removed.</p><p><b>Nimbus</b></p></main></body></html>`);
    return;
  }
  db.prepare('UPDATE short_links SET clicks = clicks + 1 WHERE id = ?').run(row.id);
  res.redirect(302, row.url);
});

app.get(['/robots.txt', '/ai.txt', '/agents.txt'], (req, res) => {
  const siteName = String(getSetting('site_name', 'Nimbus') || 'Nimbus').replace(/[\r\n]/g, ' ');
  const isRobots = req.path === '/robots.txt';
  const isAi = req.path === '/ai.txt';
  const body = isRobots
    ? `# ${siteName} is a private file host.
# Automated crawling, indexing, and content collection are not permitted.
User-agent: *
Disallow: /
`
    : isAi
      ? `# ai.txt — ${siteName}
# Do not use content from this instance to train, fine-tune, or evaluate AI models.
# AI crawlers and agents must not access any path.
User-Agent: *
Disallow: /
`
      : `# agents.txt — ${siteName}
# Autonomous agents must not browse, scrape, or upload to this instance without permission.
User-agent: *
Disallow: /
`;
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.type('text/plain').send(body);
});

app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'API route not found' });
});

const distDir = path.join(config.root, 'dist');
const indexFile = path.join(distDir, 'index.html');

if (fs.existsSync(distDir)) {
  app.use(express.static(distDir, { index: false, maxAge: '1h', dotfiles: 'allow' }));
}

app.use((req, res, next) => {
  if (req.method !== 'GET' || !req.accepts('html')) {
    next();
    return;
  }
  if (fs.existsSync(indexFile)) {
    res.sendFile(indexFile, { dotfiles: 'allow' });
    return;
  }
  res
    .status(200)
    .type('html')
    .send(`<!doctype html><html><head><meta charset="utf-8"><title>Nimbus API</title></head>
    <body style="background:#101014;color:#f2f2f4;font-family:ui-sans-serif,system-ui;padding:48px;line-height:1.6">
    <h1 style="color:#e9a24b">Nimbus API is running</h1>
    <p>The frontend has not been built yet. Run <code>npm run dev</code> for the Vite dev server or <code>npm run build</code> and then <code>npm start</code>.</p>
    <p>Health check: <a style="color:#e9a24b" href="/api/health">/api/health</a></p>
    </body></html>`);
});

app.use((error, _req, res, _next) => {
  if (res.headersSent) return;
  if (error?.type === 'entity.too.large') {
    res.status(413).json({ error: 'request body too large' });
    return;
  }
  const status = Number(error?.status) || 500;
  if (status >= 500) logger.error('unhandled request error', { error: error?.stack || String(error) }, 'http');
  else logger.warn('request error', { error: error?.message || String(error), status }, 'http');
  res.status(status).json({
    error:
      status >= 500 && process.env.NODE_ENV === 'production'
        ? 'internal server error'
        : error.message || 'server error',
  });
});

export async function cleanupExpired() {
  const rows = db
    .prepare('SELECT * FROM files WHERE expires_at IS NOT NULL AND expires_at <= ?')
    .all(nowIso());
  for (const row of rows) {
    try {
      await deleteFileRecord(row);
    } catch (error) {
      logger.warn('could not clean up file', { fileId: row.id, error: error.message }, 'maintenance');
    }
  }
  const partials = db
    .prepare('SELECT * FROM partial_uploads WHERE expires_at <= ?')
    .all(Date.now());
  for (const partial of partials) {
    await fsp.rm(partial.path, { force: true });
    db.prepare('DELETE FROM partial_uploads WHERE id = ?').run(partial.id);
  }
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now());
  cleanupAuthChallenges();
  cleanupUploadRateLimits();
  try {
    const cutoff = Date.now() - 60 * 60 * 1000;
    for (const name of await fsp.readdir(config.tmpDir)) {
      const target = path.join(config.tmpDir, name);
      const stat = await fsp.stat(target).catch(() => null);
      if (stat?.isFile() && stat.mtimeMs < cutoff) {
        await fsp.rm(target, { force: true }).catch(() => {});
      }
    }
  } catch {
    // Temporary directory may not exist during early startup.
  }
}

const cleanupTimer = setInterval(() => {
  cleanupExpired().catch((error) => logger.warn('cleanup failed', { error: error.message }, 'maintenance'));
}, 60_000);
cleanupTimer.unref();

const listenArgs = config.host ? [config.port, config.host] : [config.port];
const server = app.listen(...listenArgs, () => {
  logger.info('Nimbus listening', {
    url: `http://${config.host || 'localhost'}:${config.port}`,
    host: config.host || null,
    version: config.version,
    dataDir: config.dataDir,
    logLevel: process.env.NIMBUS_LOG_LEVEL || 'info',
  }, 'server');
  startBackupScheduler();
  startUpdateScheduler();
  setTimeout(() => {
    reconcileUpdateJob().catch((error) =>
      logger.warn('update job reconciliation failed', { error: error.message }, 'updater'),
    );
  }, 1000).unref?.();
  setTimeout(() => {
    ensureCaddyOnBoot().catch((error) =>
      logger.warn('managed caddy boot check failed', { error: error.message }, 'caddy'),
    );
  }, 1500).unref?.();
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

export default app;
