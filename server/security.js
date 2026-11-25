import crypto from 'node:crypto';

// Upper bound for password input. Hashing very large inputs is a DoS vector
// (scrypt cost grows with the supplied password buffer), so every endpoint that
// accepts a password rejects anything longer than this.
export const MAX_PASSWORD_LENGTH = 128;

const SECRET_PREFIX = 'enc:v1:';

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


export function hashPasswordAsync(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  return new Promise((resolve, reject) => {
    crypto.scrypt(String(password), salt, 64, (error, derived) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(`scrypt$${salt}$${derived.toString('hex')}`);
    });
  });
}

function secretKey(secret) {
  return crypto.createHash('sha256').update(String(secret)).digest();
}

// AES-256-GCM envelope used for at-rest secrets (TOTP). The format is
// `enc:v1:<iv>:<tag>:<ciphertext>` with base64url segments. Anything without
// the `enc:v1:` prefix is treated as plaintext for backward compatibility with
// rows written before encryption was introduced.
export function encryptSecret(plaintext, secret) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', secretKey(secret), iv);
  const ciphertext = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${SECRET_PREFIX}${iv.toString('base64url')}:${tag.toString('base64url')}:${ciphertext.toString('base64url')}`;
}

export function decryptSecret(stored, secret) {
  if (stored == null) return stored;
  const value = String(stored);
  if (!value.startsWith(SECRET_PREFIX)) return value;
  const [ivPart, tagPart, dataPart] = value.slice(SECRET_PREFIX.length).split(':');
  if (!ivPart || !tagPart || !dataPart) return '';
  try {
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      secretKey(secret),
      Buffer.from(ivPart, 'base64url'),
    );
    decipher.setAuthTag(Buffer.from(tagPart, 'base64url'));
    return Buffer.concat([
      decipher.update(Buffer.from(dataPart, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    return '';
  }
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
