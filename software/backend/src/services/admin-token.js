import crypto from 'node:crypto';

const tokenBytes = 32;
const bearerLength = 7 + 43;
const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/i;

export function createAdminToken() {
  return crypto.randomBytes(tokenBytes).toString('base64url');
}

export function digestAdminToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function parseAdminBearer(rawHeaders) {
  let credential;
  for (let index = 0; index < rawHeaders.length; index += 2) {
    if (rawHeaders[index].toLowerCase() !== 'authorization') continue;
    if (credential !== undefined) return null;
    credential = rawHeaders[index + 1];
  }
  if (typeof credential !== 'string' || credential.length !== bearerLength) return null;
  const token = bearer.exec(credential)?.[1];
  if (!token) return null;
  const bytes = Buffer.from(token, 'base64url');
  return bytes.length === tokenBytes && bytes.toString('base64url') === token ? token : null;
}
