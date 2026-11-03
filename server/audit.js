import { db, nowIso } from './db.js';
import { randomId } from './security.js';
import { logger } from './logger.js';

const auditLog = logger.child('audit');

export function recordAudit({
  userId = null,
  username = null,
  action,
  method = null,
  path = null,
  status = null,
  targetType = null,
  targetId = null,
  ip = null,
  userAgent = null,
  meta = null,
} = {}) {
  try {
    db.prepare(
      `INSERT INTO audit_log (
        id, user_id, username, action, method, path, status,
        target_type, target_id, ip, user_agent, meta, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      randomId(10),
      userId,
      username,
      action,
      method,
      path,
      status,
      targetType,
      targetId,
      ip,
      userAgent ? String(userAgent).slice(0, 300) : null,
      meta ? JSON.stringify(meta) : null,
      nowIso(),
    );
  } catch (error) {
    auditLog.warn('could not write audit entry', { error: error.message, action });
  }
}

export function auditRequest(req, res, next) {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    next();
    return;
  }
  if (!req.originalUrl.startsWith('/api/')) {
    next();
    return;
  }
  res.on('finish', () => {
    const user = req.user || req.auditUser || null;
    const safePath = req.originalUrl
      .split('?')[0]
      .replace(/\/api\/invites\/[^/]+\/register/, '/api/invites/[redacted]/register');
    const meta = {};
    if (req.authType) meta.authType = req.authType;
    if (req.originalUrl.startsWith('/api/auth/login') && req.body?.username) {
      meta.username = String(req.body.username).slice(0, 64);
    }
    if (req.publicUpload) meta.publicUpload = true;
    recordAudit({
      userId: user?.id || null,
      username: user?.username || null,
      action: `${req.method} ${safePath}`,
      method: req.method,
      path: safePath,
      status: res.statusCode,
      ip: req.ip || req.socket?.remoteAddress || null,
      userAgent: req.headers['user-agent'] || null,
      meta: Object.keys(meta).length ? meta : null,
    });
  });
  next();
}
