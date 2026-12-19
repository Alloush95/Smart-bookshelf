import crypto from 'node:crypto';

const profile = Object.freeze({ N: 131072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 });
const saltBytes = 16;
const keyBytes = 64;
const prefix = 'scrypt$1$131072$8$1$';
const encodedLength = prefix.length + saltBytes * 2 + 1 + keyBytes * 2;
const canonicalHash = /^scrypt\$1\$131072\$8\$1\$([a-f0-9]{32})\$([a-f0-9]{128})$/;
let active = 0;

export class PasswordError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

export function isSafePassword(password) {
  return typeof password === 'string' && password.length > 0 && password.length <= 256 &&
    Buffer.byteLength(password, 'utf8') <= 512 && password.isWellFormed() &&
    !/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(password) && [...password].length <= 128;
}

export function isValidNewPassword(password) {
  return isSafePassword(password) && [...password].length >= 15;
}

async function derive(password, salt) {
  if (active >= 2) throw new PasswordError('PASSWORD_CAPACITY_EXHAUSTED');
  active += 1;
  try {
    return await new Promise((resolve, reject) => {
      crypto.scrypt(password, salt, keyBytes, profile, (error, key) => {
        if (error || !Buffer.isBuffer(key) || key.length !== keyBytes) reject(new PasswordError('PASSWORD_HASH_FAILED'));
        else resolve(key);
      });
    });
  } catch {
    throw new PasswordError('PASSWORD_HASH_FAILED');
  } finally {
    active -= 1;
  }
}

export async function hashPassword(password) {
  if (!isValidNewPassword(password)) throw new PasswordError('PASSWORD_POLICY');
  let salt;
  try { salt = crypto.randomBytes(saltBytes); } catch { throw new PasswordError('PASSWORD_HASH_FAILED'); }
  const key = await derive(password, salt);
  return `${prefix}${salt.toString('hex')}$${key.toString('hex')}`;
}

export async function verifyPassword(password, encoded, { useDummy = false } = {}) {
  if (!isSafePassword(password)) return false;
  const match = typeof encoded === 'string' && encoded.length === encodedLength ? canonicalHash.exec(encoded) : null;
  if (!match && !useDummy) return false;
  const salt = match ? Buffer.from(match[1], 'hex') : Buffer.alloc(saltBytes);
  const expected = match ? Buffer.from(match[2], 'hex') : Buffer.alloc(keyBytes);
  if (salt.length !== saltBytes || expected.length !== keyBytes) return false;
  const actual = await derive(password, salt);
  const matches = actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  return Boolean(match) && matches;
}
