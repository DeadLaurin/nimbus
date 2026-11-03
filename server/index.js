import fs from 'node:fs';
import fsp from 'node:fs/promises';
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
import { deleteFileRecord, fileRouter, uploadRouter } from './uploads.js';

const app = express();

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false, limit: '128kb' }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});
app.use(attachAuth);
app.use(requestLogger);
app.use(auditRequest);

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
  const row = db
    .prepare('SELECT * FROM short_links WHERE code = ?')
    .get(String(req.params.code));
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
}

const cleanupTimer = setInterval(() => {
  cleanupExpired().catch((error) => logger.warn('cleanup failed', { error: error.message }, 'maintenance'));
}, 60_000);
cleanupTimer.unref();

const server = app.listen(config.port, () => {
  logger.info('Nimbus listening', {
    url: `http://localhost:${config.port}`,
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
