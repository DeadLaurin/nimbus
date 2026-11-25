import crypto from 'node:crypto';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buffer) {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += ALPHABET[(value << (5 - bits)) & 31];
  return output;
}

export function base32Decode(input) {
  const clean = String(input).toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const char of clean) {
    const index = ALPHABET.indexOf(char);
    if (index < 0) continue;
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateTotpSecret() {
  return base32Encode(crypto.randomBytes(20));
}

export function generateTotp(secret, { timestamp = Date.now(), step = 30, digits = 6 } = {}) {
  const counter = Math.floor(timestamp / 1000 / step);
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', base32Decode(secret)).update(buffer).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(code % 10 ** digits).padStart(digits, '0');
}

// Returns the matched integer time-step, or null when no step matches. The step
// lets callers persist a monotonically increasing counter to reject replays.
export function verifyTotpStep(secret, token, window = 1, { timestamp = Date.now(), step = 30 } = {}) {
  const normalized = String(token || '').replace(/\D/g, '');
  if (normalized.length !== 6) return null;
  const counter = Math.floor(timestamp / 1000 / step);
  for (let offset = -window; offset <= window; offset += 1) {
    const candidate = counter + offset;
    const expected = generateTotp(secret, { timestamp: candidate * step * 1000, step });
    const left = Buffer.from(expected);
    const right = Buffer.from(normalized);
    if (left.length === right.length && crypto.timingSafeEqual(left, right)) return candidate;
  }
  return null;
}

export function verifyTotp(secret, token, window = 1) {
  return verifyTotpStep(secret, token, window) !== null;
}

export function otpauthUrl({ secret, username, issuer = 'Nimbus' }) {
  const label = `${issuer}:${username}`;
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: 'SHA1',
    digits: '6',
    period: '30',
  });
  return `otpauth://totp/${encodeURIComponent(label)}?${params.toString()}`;
}

export function generateRecoveryCodes(count = 8) {
  return Array.from({ length: count }, () => {
    // 16 random bytes = 128 bits of entropy, rendered as 8 groups of 4 hex chars.
    const raw = crypto.randomBytes(16).toString('hex').toUpperCase();
    return raw.match(/.{1,4}/g).join('-');
  });
}

export function normalizeRecoveryCode(code) {
  return String(code || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}
