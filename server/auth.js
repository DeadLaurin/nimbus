import crypto from 'node:crypto';
import { Router } from 'express';
import QRCode from 'qrcode';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { config } from './config.js';
import {
  createSession,
  db,
  deleteSession,
  deleteUserSessions,
  getApiTokenByHash,
  getSession,
  getSetting,
  getUserPreferences,
  nowIso,
  publicUser,
} from './db.js';
import { logger } from './logger.js';
import {
  encryptSecret,
  decryptSecret,
  hashPassword,
  hashPasswordAsync,
  MAX_PASSWORD_LENGTH,
  randomId,
  sha256,
  verifyPasswordAsync,
} from './security.js';
import {
  generateRecoveryCodes,
  generateTotpSecret,
  normalizeRecoveryCode,
  otpauthUrl,
  verifyTotpStep,
} from './totp.js';

const authLog = logger.child('auth');
const loginAttempts = new Map();
const twoFactorAttempts = new Map();
const DUMMY_PASSWORD_HASH = hashPassword('nimbus-timing-placeholder');

function decodeCookie(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function parseCookies(header = '') {
  return Object.fromEntries(
    String(header)
      .split(';')
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const index = part.indexOf('=');
        if (index < 0) return [part, ''];
        return [part.slice(0, index), decodeCookie(part.slice(index + 1))];
      }),
  );
}

function clientIp(req) {
  return String(req.ip || req.socket?.remoteAddress || '');
}

function lockdownActive() {
  return getSetting('lockdown') === '1';
}

export function secureCookies(req) {
  if (config.secureCookies) return true;
  if (String(config.publicUrl || getSetting('site_url', '')).startsWith('https://')) return true;
  if (req?.secure) return true;
  const forwarded = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return forwarded === 'https';
}

export function siteOrigin(req) {
  const configured = config.publicUrl || getSetting('site_url', '');
  if (configured) {
    try {
      return new URL(configured).origin;
    } catch {
      // Fall through to the request origin.
    }
  }
  return `${req.protocol}://${req.get('host')}`;
}

function rpInfo(req) {
  const configured = config.publicUrl || getSetting('site_url', '');
  // In production, fail closed instead of trusting an arbitrary Host header for
  // WebAuthn origins. Dev/test keep the request-derived fallback so that setups
  // without a configured site URL still work.
  if (!configured && process.env.NODE_ENV === 'production') {
    throw new Error('a site URL must be configured before using passkeys in production');
  }
  const origin = siteOrigin(req);
  const url = new URL(origin);
  return { rpID: url.hostname, origin };
}

function base64url(buffer) {
  return Buffer.from(buffer).toString('base64url');
}

export function authContext(req) {
  if (req.user) return { user: req.user, authType: req.authType };
  const cookies = parseCookies(req.headers.cookie);
  const sessionId = cookies[config.sessionCookie];
  if (sessionId) {
    const sessionUser = getSession(sessionId);
    if (sessionUser) {
      if (lockdownActive() && sessionUser.role !== 'admin') return null;
      req.user = sessionUser;
      req.authType = 'session';
      return { user: sessionUser, authType: 'session' };
    }
  }

  const authorization = String(req.headers.authorization || '').trim();
  if (!authorization) return null;
  const token = authorization.replace(/^Bearer\s+/i, '').trim();
  if (!token) return null;
  const record = getApiTokenByHash(sha256(token));
  if (!record) return null;
  if (lockdownActive() && record.user.role !== 'admin') return null;
  req.user = record.user;
  req.authType = 'token';
  req.apiToken = record;
  return { user: record.user, authType: 'token' };
}

export function attachAuth(req, _res, next) {
  try {
    authContext(req);
  } catch (error) {
    next(error);
    return;
  }
  next();
}

export function requireSession(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'authentication required' });
  if (req.authType !== 'session') {
    return res.status(403).json({ error: 'this action requires a browser session' });
  }
  next();
}

export function requireAuth(req, res, next) {
  if (!req.user) {
    res.status(401).json({ error: 'authentication required' });
    return;
  }
  next();
}

export function requireAdmin(req, res, next) {
  if (!req.user) {
    res.status(401).json({ error: 'authentication required' });
    return;
  }
  if (req.authType !== 'session') {
    res.status(403).json({ error: 'admin actions require a browser session' });
    return;
  }
  if (req.user.role !== 'admin') {
    res.status(403).json({ error: 'administrator access required' });
    return;
  }
  next();
}

export function requireUploadAuth(req, res, next) {
  if (req.user) {
    next();
    return;
  }
  if (getSetting('public_uploads') === '1' && !lockdownActive()) {
    const owner = db
      .prepare("SELECT * FROM users WHERE role = 'admin' AND status = 'active' ORDER BY created_at ASC LIMIT 1")
      .get();
    if (!owner) {
      res.status(503).json({ error: 'public uploads are enabled but no administrator exists' });
      return;
    }
    req.user = owner;
    req.authType = 'public';
    req.publicUpload = true;
    next();
    return;
  }
  res.status(401).json({ error: 'no authorization' });
}

export function sessionCookie(res, sessionId, req) {
  res.cookie(config.sessionCookie, sessionId, {
    httpOnly: true,
    sameSite: 'lax',
    secure: secureCookies(req),
    path: '/',
    maxAge: config.sessionTtlMs,
  });
}

const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const rateLimitBuckets = new Map();

function bucketMap(bucket) {
  let map = rateLimitBuckets.get(bucket);
  if (!map) {
    map = new Map();
    rateLimitBuckets.set(bucket, map);
  }
  return map;
}

// Pure check: does not increment, so callers control when an attempt is counted.
export function loginAllowed(key, max = 20, map = loginAttempts) {
  const now = Date.now();
  const record = map.get(key);
  if (!record || now - record.started > RATE_LIMIT_WINDOW_MS) return true;
  return record.count < max;
}

function recordAttempt(key, map = loginAttempts) {
  const now = Date.now();
  const record = map.get(key);
  if (!record || now - record.started > RATE_LIMIT_WINDOW_MS) {
    map.set(key, { count: 1, started: now });
    return;
  }
  record.count += 1;
}

export function recordLoginFailure(key) {
  recordAttempt(key);
}

function clearLoginAttempts(key) {
  loginAttempts.delete(key);
}

// Generic named-bucket limiter used by other routers (invites, passkeys).
export function rateLimitAllowed(bucket, key, max = 30) {
  return loginAllowed(key, max, bucketMap(bucket));
}

export function recordRateLimit(bucket, key) {
  recordAttempt(key, bucketMap(bucket));
}

export function clearRateLimit(bucket, key) {
  bucketMap(bucket).delete(key);
}

function twoFactorAllowed(userId) {
  return loginAllowed(userId, 10, twoFactorAttempts);
}

function recordTwoFactorFailure(userId) {
  recordAttempt(userId, twoFactorAttempts);
}

function clearTwoFactorAttempts(userId) {
  twoFactorAttempts.delete(userId);
}

function normalizeUsername(value) {
  return String(value || '').trim().toLowerCase();
}

function recoveryCodeHash(normalized) {
  return crypto.createHmac('sha256', config.secret).update(normalized).digest('hex');
}

// Decrypt a stored TOTP secret, transparently accepting legacy plaintext rows.
function totpSecret(user) {
  return user?.two_factor_secret ? decryptSecret(user.two_factor_secret, config.secret) : '';
}

// Atomically claim a TOTP time-step. Returns true when the step is newer than
// the last one recorded for this user (i.e. not a replay).
function claimTotpStep(userId, step) {
  const result = db
    .prepare(
      'UPDATE users SET totp_last_step = ? WHERE id = ? AND (totp_last_step IS NULL OR totp_last_step < ?)',
    )
    .run(step, userId, step);
  return Number(result.changes) === 1;
}

function loginUser(req, res, user) {
  if (lockdownActive() && user.role !== 'admin') {
    res.status(423).json({ error: 'lockdown is active; only administrators can sign in' });
    return;
  }
  if (user.status !== 'active') {
    res.status(423).json({
      error:
        user.status === 'locked'
          ? `account locked${user.locked_reason ? `: ${user.locked_reason}` : ''}`
          : 'account disabled',
    });
    return;
  }
  sessionCookie(res, createSession(user.id, req.headers['user-agent'], clientIp(req)), req);
  req.user = user;
  req.auditUser = user;
  db.prepare('UPDATE users SET last_login_at = ?, updated_at = ? WHERE id = ?').run(
    nowIso(),
    nowIso(),
    user.id,
  );
  authLog.info('signed in', { userId: user.id, username: user.username, ip: clientIp(req) });
  res.json({ user: publicUser({ ...user, last_login_at: nowIso() }) });
}

export function cleanupAuthChallenges() {
  const now = Date.now();
  db.prepare('DELETE FROM login_challenges WHERE expires_at <= ?').run(now);
  db.prepare('DELETE FROM webauthn_challenges WHERE expires_at <= ?').run(now);
  const prune = (map) => {
    for (const [key, record] of map) {
      if (now - record.started > RATE_LIMIT_WINDOW_MS) map.delete(key);
    }
  };
  prune(loginAttempts);
  prune(twoFactorAttempts);
  for (const map of rateLimitBuckets.values()) prune(map);
}

export const authRouter = Router();

authRouter.post('/login', async (req, res) => {
  const username = normalizeUsername(req.body?.username);
  const password = String(req.body?.password || '');
  const attemptKey = `${clientIp(req)}:${username}`;
  const ipKey = `ip:${clientIp(req)}`;
  const accountKey = `account:${username}`;
  if (!loginAllowed(attemptKey, 20) || !loginAllowed(ipKey, 100) || !loginAllowed(accountKey, 20)) {
    authLog.warn('login rate limited', { username, ip: clientIp(req) });
    res.status(429).json({ error: 'too many attempts, try again later' });
    return;
  }
  if (!username || !password) {
    res.status(400).json({ error: 'username and password are required' });
    return;
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    recordLoginFailure(attemptKey);
    recordLoginFailure(ipKey);
    recordLoginFailure(accountKey);
    authLog.warn('login rejected', { username, ip: clientIp(req), reason: 'password too long' });
    res.status(400).json({ error: 'password is too long' });
    return;
  }
  const user = db.prepare('SELECT * FROM users WHERE lower(username) = ?').get(username);
  const passwordValid = await verifyPasswordAsync(password, user?.password_hash || DUMMY_PASSWORD_HASH);
  if (!user || !passwordValid) {
    // Only failures consume rate-limit budget; successful logins must not lock
    // out subsequent attempts from the same IP/account.
    recordLoginFailure(attemptKey);
    recordLoginFailure(ipKey);
    recordLoginFailure(accountKey);
    authLog.warn('login rejected', { username, ip: clientIp(req) });
    res.status(401).json({ error: 'invalid username or password' });
    return;
  }
  if (lockdownActive() && user.role !== 'admin') {
    authLog.warn('lockdown blocked sign-in', { userId: user.id, username });
    res.status(423).json({ error: 'lockdown is active; only administrators can sign in' });
    return;
  }
  if (user.status !== 'active') {
    authLog.warn('locked account login rejected', { userId: user.id, username });
    res.status(423).json({
      error:
        user.status === 'locked'
          ? `account locked${user.locked_reason ? `: ${user.locked_reason}` : ''}`
          : 'account disabled',
    });
    return;
  }
  if (user.two_factor_enabled) {
    if (!twoFactorAllowed(user.id)) {
      res.status(429).json({ error: 'too many two-factor attempts, try again later' });
      return;
    }
    const challengeId = randomId(24);
    db.prepare(
      'INSERT INTO login_challenges (id, user_id, expires_at, attempts, created_at) VALUES (?, ?, ?, 0, ?)',
    ).run(challengeId, user.id, Date.now() + config.loginChallengeTtlMs, nowIso());
    authLog.info('two-factor challenge issued', { userId: user.id, username });
    res.json({
      requires2fa: true,
      challengeId,
      username: user.username,
      expiresInSeconds: Math.round(config.loginChallengeTtlMs / 1000),
    });
    return;
  }
  clearLoginAttempts(attemptKey);
  clearLoginAttempts(accountKey);
  loginUser(req, res, user);
});

authRouter.post('/2fa/verify', (req, res) => {
  const challengeId = String(req.body?.challengeId || '');
  const code = String(req.body?.code || '');
  const recoveryCode = String(req.body?.recoveryCode || '');
  const challenge = db.prepare('SELECT * FROM login_challenges WHERE id = ?').get(challengeId);
  if (!challenge || Number(challenge.expires_at) <= Date.now()) {
    res.status(401).json({ error: 'two-factor challenge expired, sign in again' });
    return;
  }
  if (Number(challenge.attempts) >= 5) {
    db.prepare('DELETE FROM login_challenges WHERE id = ?').run(challenge.id);
    res.status(429).json({ error: 'too many verification attempts, sign in again' });
    return;
  }
  // Atomically burn an attempt before verifying so concurrent requests cannot
  // exceed the allowed number of guesses.
  const consumed = db
    .prepare(
      'UPDATE login_challenges SET attempts = attempts + 1 WHERE id = ? AND attempts < 5 AND expires_at > ?',
    )
    .run(challenge.id, Date.now());
  if (Number(consumed.changes) !== 1) {
    db.prepare('DELETE FROM login_challenges WHERE id = ?').run(challenge.id);
    res.status(429).json({ error: 'too many verification attempts, sign in again' });
    return;
  }
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(challenge.user_id);
  if (!user || user.status !== 'active') {
    db.prepare('DELETE FROM login_challenges WHERE id = ?').run(challenge.id);
    res.status(423).json({ error: 'account is not active' });
    return;
  }

  let verified = false;
  if (recoveryCode) {
    const normalized = normalizeRecoveryCode(recoveryCode);
    // New codes are HMAC'd with the instance secret; fall back to the legacy
    // unsalted SHA-256 digest so previously issued codes keep working.
    const recovery = db
      .prepare(
        `SELECT * FROM recovery_codes
         WHERE user_id = ? AND used_at IS NULL AND code_hash IN (?, ?)
         LIMIT 1`,
      )
      .get(user.id, recoveryCodeHash(normalized), sha256(normalized));
    if (recovery) {
      const claimed = db
        .prepare('UPDATE recovery_codes SET used_at = ? WHERE id = ? AND used_at IS NULL')
        .run(nowIso(), recovery.id);
      verified = Number(claimed.changes) === 1;
    }
  } else if (user.two_factor_enabled && user.two_factor_secret) {
    const step = verifyTotpStep(totpSecret(user), code);
    if (step !== null) verified = claimTotpStep(user.id, step);
  }

  if (!verified) {
    if (!twoFactorAllowed(user.id)) {
      db.prepare('DELETE FROM login_challenges WHERE id = ?').run(challenge.id);
      res.status(429).json({ error: 'too many two-factor attempts, sign in again later' });
      return;
    }
    recordTwoFactorFailure(user.id);
    authLog.warn('two-factor verification failed', {
      userId: user.id,
      attempts: Number(challenge.attempts) + 1,
    });
    res.status(401).json({ error: 'invalid authentication code' });
    return;
  }

  db.prepare('DELETE FROM login_challenges WHERE id = ?').run(challenge.id);
  clearLoginAttempts(`${clientIp(req)}:${user.username.toLowerCase()}`);
  clearLoginAttempts(`account:${user.username.toLowerCase()}`);
  clearTwoFactorAttempts(user.id);
  loginUser(req, res, user);
});


authRouter.post('/logout', (req, res) => {
  const cookies = parseCookies(req.headers.cookie);
  deleteSession(cookies[config.sessionCookie]);
  res.clearCookie(config.sessionCookie, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: secureCookies(req),
  });
  res.json({ ok: true });
});

authRouter.get('/me', (req, res) => {
  if (!req.user) {
    res.status(401).json({ error: 'authentication required' });
    return;
  }
  res.json({ user: publicUser(req.user), authType: req.authType });
});

authRouter.post('/password', requireSession, async (req, res) => {
  const currentPassword = String(req.body?.currentPassword || '');
  const newPassword = String(req.body?.newPassword || '');
  if (newPassword.length < 8) {
    res.status(400).json({ error: 'new password must be at least 8 characters' });
    return;
  }
  if (newPassword.length > MAX_PASSWORD_LENGTH || currentPassword.length > MAX_PASSWORD_LENGTH) {
    res.status(400).json({ error: `passwords must be at most ${MAX_PASSWORD_LENGTH} characters` });
    return;
  }
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!user || !(await verifyPasswordAsync(currentPassword, user.password_hash))) {
    res.status(401).json({ error: 'current password is incorrect' });
    return;
  }
  const nextHash = await hashPasswordAsync(newPassword);
  db.prepare(
    'UPDATE users SET password_hash = ?, must_change_password = 0, updated_at = ? WHERE id = ?',
  ).run(nextHash, nowIso(), user.id);
  const cookies = parseCookies(req.headers.cookie);
  deleteUserSessions(user.id, cookies[config.sessionCookie]);
  db.prepare('DELETE FROM api_tokens WHERE user_id = ?').run(user.id);
  db.prepare('DELETE FROM passkeys WHERE user_id = ?').run(user.id);
  authLog.info('password changed', { userId: user.id });
  res.json({ ok: true });
});

// ---- TOTP two-factor authentication --------------------------------------

authRouter.get('/security', requireAuth, (req, res) => {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  const passkeys = db
    .prepare('SELECT id, name, created_at, last_used_at FROM passkeys WHERE user_id = ? ORDER BY created_at DESC')
    .all(user.id);
  const recoveryRemaining = Number(
    db
      .prepare('SELECT COUNT(*) AS count FROM recovery_codes WHERE user_id = ? AND used_at IS NULL')
      .get(user.id).count || 0,
  );
  res.json({
    twoFactorEnabled: Boolean(user.two_factor_enabled),
    recoveryCodesRemaining: recoveryRemaining,
    passkeys: passkeys.map((passkey) => ({
      id: passkey.id,
      name: passkey.name,
      createdAt: passkey.created_at,
      lastUsedAt: passkey.last_used_at,
    })),
  });
});

authRouter.post('/2fa/setup', requireSession, async (req, res, next) => {
  try {
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    if (user.two_factor_enabled) {
      res.status(409).json({ error: 'two-factor authentication is already enabled' });
      return;
    }
    const secret = generateTotpSecret();
    db.prepare('UPDATE users SET two_factor_secret = ?, updated_at = ? WHERE id = ?').run(
      encryptSecret(secret, config.secret),
      nowIso(),
      user.id,
    );
    const uri = otpauthUrl({
      secret,
      username: user.username,
      issuer: getSetting('site_name', 'Nimbus'),
    });
    const qrDataUrl = await QRCode.toDataURL(uri, {
      margin: 1,
      width: 240,
      color: { dark: '#f2f2f4', light: '#17171d' },
    });
    res.json({ secret, otpauth: uri, qrDataUrl });
  } catch (error) {
    next(error);
  }
});

authRouter.post('/2fa/enable', requireSession, (req, res) => {
  const code = String(req.body?.code || '');
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!user.two_factor_secret) {
    res.status(400).json({ error: 'start two-factor setup first' });
    return;
  }
  // This route runs inside an authenticated session and the secret is not yet
  // active, so a matched step is validated but does not advance the login
  // replay counter.
  if (verifyTotpStep(totpSecret(user), code) === null) {
    res.status(400).json({ error: 'invalid authenticator code' });
    return;
  }
  const codes = generateRecoveryCodes();
  db.prepare('DELETE FROM recovery_codes WHERE user_id = ?').run(user.id);
  const insert = db.prepare(
    'INSERT INTO recovery_codes (id, user_id, code_hash, created_at) VALUES (?, ?, ?, ?)',
  );
  for (const recovery of codes) {
    insert.run(
      randomId(8),
      user.id,
      recoveryCodeHash(normalizeRecoveryCode(recovery)),
      nowIso(),
    );
  }
  db.prepare('UPDATE users SET two_factor_enabled = 1, updated_at = ? WHERE id = ?').run(
    nowIso(),
    user.id,
  );
  authLog.info('two-factor enabled', { userId: user.id });
  res.json({ ok: true, recoveryCodes: codes });
});

authRouter.post('/2fa/disable', requireSession, async (req, res) => {
  const password = String(req.body?.password || '');
  const code = String(req.body?.code || '');
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!user.two_factor_enabled) {
    res.status(400).json({ error: 'two-factor authentication is not enabled' });
    return;
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    res.status(400).json({ error: `passwords must be at most ${MAX_PASSWORD_LENGTH} characters` });
    return;
  }
  if (!(await verifyPasswordAsync(password, user.password_hash))) {
    res.status(401).json({ error: 'password is incorrect' });
    return;
  }
  // Disabling only requires a currently valid step; it must not consume the
  // step that a fresh sign-in would use, so no replay counter update here.
  if (verifyTotpStep(totpSecret(user), code) === null) {
    res.status(400).json({ error: 'invalid authenticator code' });
    return;
  }
  db.prepare(
    'UPDATE users SET two_factor_enabled = 0, two_factor_secret = NULL, updated_at = ? WHERE id = ?',
  ).run(nowIso(), user.id);
  db.prepare('DELETE FROM recovery_codes WHERE user_id = ?').run(user.id);
  authLog.info('two-factor disabled', { userId: user.id });
  res.json({ ok: true });
});

// ---- Passkeys (WebAuthn) -------------------------------------------------

authRouter.get('/passkeys', requireAuth, (req, res) => {
  const rows = db
    .prepare(
      'SELECT id, name, created_at, last_used_at FROM passkeys WHERE user_id = ? ORDER BY created_at DESC',
    )
    .all(req.user.id);
  res.json({
    passkeys: rows.map((row) => ({
      id: row.id,
      name: row.name,
      createdAt: row.created_at,
      lastUsedAt: row.last_used_at,
    })),
  });
});

authRouter.post('/passkeys/options', requireSession, async (req, res, next) => {
  try {
    const { rpID } = rpInfo(req);
    const existing = db.prepare('SELECT * FROM passkeys WHERE user_id = ?').all(req.user.id);
    const options = await generateRegistrationOptions({
      rpName: getSetting('site_name', 'Nimbus'),
      rpID,
      userID: Buffer.from(req.user.id),
      userName: req.user.username,
      userDisplayName: req.user.display_name || req.user.username,
      attestationType: 'none',
      excludeCredentials: existing.map((passkey) => ({
        id: passkey.credential_id,
        transports: passkey.transports ? JSON.parse(passkey.transports) : undefined,
      })),
      authenticatorSelection: {
        residentKey: 'preferred',
        userVerification: 'preferred',
      },
    });
    const challengeId = randomId(18);
    db.prepare(
      'INSERT INTO webauthn_challenges (id, user_id, type, challenge, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      challengeId,
      req.user.id,
      'registration',
      options.challenge,
      Date.now() + config.webauthnChallengeTtlMs,
      nowIso(),
    );
    res.json({ options, challengeId });
  } catch (error) {
    next(error);
  }
});

authRouter.post('/passkeys/verify', requireSession, async (req, res, next) => {
  try {
    const challengeId = String(req.body?.challengeId || '');
    const challenge = db
      .prepare("SELECT * FROM webauthn_challenges WHERE id = ? AND type = 'registration'")
      .get(challengeId);
    if (!challenge || challenge.user_id !== req.user.id || Number(challenge.expires_at) <= Date.now()) {
      res.status(400).json({ error: 'registration challenge expired' });
      return;
    }
    // Consume the challenge atomically before verification so a concurrent
    // request cannot reuse the same registration challenge.
    const consumed = db
      .prepare(
        "DELETE FROM webauthn_challenges WHERE id = ? AND type = 'registration' AND expires_at > ?",
      )
      .run(challengeId, Date.now());
    if (Number(consumed.changes) !== 1) {
      res.status(400).json({ error: 'registration challenge expired' });
      return;
    }
    const { rpID, origin } = rpInfo(req);
    const verification = await verifyRegistrationResponse({
      response: req.body?.response,
      expectedChallenge: challenge.challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: true,
    });
    if (!verification.verified || !verification.registrationInfo) {
      res.status(400).json({ error: 'passkey registration could not be verified' });
      return;
    }
    const credential = verification.registrationInfo.credential;
    const name = String(req.body?.name || 'Passkey').trim().slice(0, 48) || 'Passkey';
    db.prepare(
      `INSERT INTO passkeys (id, user_id, name, credential_id, public_key, counter, transports, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      randomId(10),
      req.user.id,
      name,
      credential.id,
      base64url(credential.publicKey),
      credential.counter || 0,
      JSON.stringify(credential.transports || []),
      nowIso(),
    );
    authLog.info('passkey registered', { userId: req.user.id, name });
    res.status(201).json({ ok: true });
  } catch (error) {
    next(error);
  }
});

authRouter.delete('/passkeys/:id', requireSession, (req, res) => {
  const result = db
    .prepare('DELETE FROM passkeys WHERE id = ? AND user_id = ?')
    .run(req.params.id, req.user.id);
  if (!Number(result.changes)) {
    res.status(404).json({ error: 'passkey not found' });
    return;
  }
  authLog.info('passkey removed', { userId: req.user.id, passkeyId: req.params.id });
  res.json({ ok: true });
});

authRouter.post('/passkeys/authenticate/options', async (req, res, next) => {
  try {
    const ip = clientIp(req);
    if (!rateLimitAllowed('passkey-options', ip, 60)) {
      authLog.warn('passkey options rate limited', { ip });
      res.status(429).json({ error: 'too many attempts, try again later' });
      return;
    }
    recordRateLimit('passkey-options', ip);
    const { rpID } = rpInfo(req);
    const options = await generateAuthenticationOptions({
      rpID,
      userVerification: 'preferred',
      allowCredentials: [],
    });
    const challengeId = randomId(18);
    db.prepare(
      'INSERT INTO webauthn_challenges (id, user_id, type, challenge, expires_at, created_at) VALUES (?, NULL, ?, ?, ?, ?)',
    ).run(
      challengeId,
      'authentication',
      options.challenge,
      Date.now() + config.webauthnChallengeTtlMs,
      nowIso(),
    );
    res.json({ options, challengeId });
  } catch (error) {
    next(error);
  }
});

authRouter.post('/passkeys/authenticate/verify', async (req, res, next) => {
  try {
    const challengeId = String(req.body?.challengeId || '');
    const challenge = db
      .prepare("SELECT * FROM webauthn_challenges WHERE id = ? AND type = 'authentication'")
      .get(challengeId);
    if (!challenge || Number(challenge.expires_at) <= Date.now()) {
      res.status(400).json({ error: 'passkey challenge expired' });
      return;
    }
    // Consume the authentication challenge before verification to block replay.
    const consumed = db
      .prepare(
        "DELETE FROM webauthn_challenges WHERE id = ? AND type = 'authentication' AND expires_at > ?",
      )
      .run(challengeId, Date.now());
    if (Number(consumed.changes) !== 1) {
      res.status(400).json({ error: 'passkey challenge expired' });
      return;
    }
    const credentialId = String(req.body?.response?.id || '');
    const passkey = db
      .prepare('SELECT * FROM passkeys WHERE credential_id = ?')
      .get(credentialId);
    if (!passkey) {
      res.status(401).json({ error: 'passkey is not registered' });
      return;
    }
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(passkey.user_id);
    if (!user || user.status !== 'active') {
      res.status(423).json({ error: 'account is not active' });
      return;
    }
    const { rpID, origin } = rpInfo(req);
    const verification = await verifyAuthenticationResponse({
      response: req.body?.response,
      expectedChallenge: challenge.challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      credential: {
        id: passkey.credential_id,
        publicKey: Buffer.from(passkey.public_key, 'base64url'),
        counter: Number(passkey.counter || 0),
        transports: passkey.transports ? JSON.parse(passkey.transports) : undefined,
      },
      requireUserVerification: true,
    });
    if (!verification.verified) {
      res.status(401).json({ error: 'passkey could not be verified' });
      return;
    }
    db.prepare('UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?').run(
      verification.authenticationInfo.newCounter,
      nowIso(),
      passkey.id,
    );
    authLog.info('passkey sign-in', { userId: user.id, ip: clientIp(req) });
    loginUser(req, res, user);
  } catch (error) {
    next(error);
  }
});

// ---- Preferences ---------------------------------------------------------

authRouter.get('/preferences', requireAuth, (req, res) => {
  res.json({ preferences: getUserPreferences(req.user.id) });
});

authRouter.patch('/preferences', requireAuth, (req, res) => {
  const allowed = [
    'declutter',
    'default_expiry',
    'default_max_views',
    'default_folder_id',
    'default_private',
    'default_link_mode',
    'copy_after_upload',
    'compress_images',
    'filename_mode',
    'strip_metadata',
  ];
  const changes = {};
  for (const key of allowed) {
    if (key in (req.body || {})) changes[key] = req.body[key];
  }
  const current = getUserPreferences(req.user.id);
  const next = { ...current, ...changes };
  if (typeof next.declutter !== 'boolean') next.declutter = Boolean(next.declutter);
  next.default_max_views = Math.max(0, Math.min(1000000, Number(next.default_max_views) || 0));
  next.default_expiry = ['', '1h', '1d', '7d', '30d'].includes(String(next.default_expiry))
    ? String(next.default_expiry)
    : '';
  next.default_folder_id = String(next.default_folder_id || '');
  next.default_link_mode = ['raw', 'preview'].includes(String(next.default_link_mode))
    ? String(next.default_link_mode)
    : 'raw';
  next.compress_images = ['off', 'balanced', 'small'].includes(String(next.compress_images))
    ? String(next.compress_images)
    : 'off';
  next.filename_mode = ['random', 'original'].includes(String(next.filename_mode))
    ? String(next.filename_mode)
    : 'random';
  next.copy_after_upload = Boolean(next.copy_after_upload);
  next.strip_metadata = Boolean(next.strip_metadata);
  if (next.default_folder_id) {
    const folder = db
      .prepare('SELECT id FROM folders WHERE id = ? AND user_id = ?')
      .get(next.default_folder_id, req.user.id);
    if (!folder) next.default_folder_id = '';
  }
  db.prepare(
    `INSERT INTO user_preferences (user_id, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(req.user.id, JSON.stringify(next), nowIso());
  res.json({ preferences: next });
});
