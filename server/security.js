import crypto from 'node:crypto';

export function randomId(bytes = 12) {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function randomToken(prefix = 'nmb') {
  return `${prefix}_${crypto.randomBytes(24).toString('base64url')}`;
}

export function shortCode(length = 7) {
  const alphabet = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i += 1) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password, stored) {
  if (!stored || !stored.startsWith('scrypt$')) return false;
  const [, salt, expected] = stored.split('$');
  if (!salt || !expected) return false;
  try {
    const actual = crypto.scryptSync(password, salt, 64);
    const expectedBuffer = Buffer.from(expected, 'hex');
    return actual.length === expectedBuffer.length && crypto.timingSafeEqual(actual, expectedBuffer);
  } catch {
    return false;
  }
}

export function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function unlockToken(fileId, passwordHash, secret) {
  return crypto.createHmac('sha256', secret).update(`${fileId}:${passwordHash}`).digest('base64url');
}

export function verifyUnlockToken(fileId, passwordHash, secret, token) {
  if (!token) return false;
  const expected = unlockToken(fileId, passwordHash, secret);
  const a = Buffer.from(expected);
  const b = Buffer.from(String(token));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}


export function verifyPasswordAsync(password, stored) {
  if (!stored || !stored.startsWith('scrypt$')) return Promise.resolve(false);
  const [, salt, expected] = stored.split('$');
  if (!salt || !expected) return Promise.resolve(false);
  return new Promise((resolve) => {
    crypto.scrypt(String(password), salt, 64, (error, derived) => {
      if (error) {
        resolve(false);
        return;
      }
      const expectedBuffer = Buffer.from(expected, 'hex');
      resolve(derived.length === expectedBuffer.length && crypto.timingSafeEqual(derived, expectedBuffer));
    });
  });
}
