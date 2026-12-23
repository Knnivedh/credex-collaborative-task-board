import crypto from 'node:crypto';

/** Password hashing: scrypt (Node built-in) with a per-user random salt. */
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt:${salt}:${hash}`;
}
export function verifyPassword(password: string, stored: string): boolean {
  const [, salt, hash] = stored.split(':');
  if (!salt || !hash) return false;
  const candidate = crypto.scryptSync(password, salt, 64);
  return crypto.timingSafeEqual(candidate, Buffer.from(hash, 'hex'));
}

/**
 * Minimal HS256 JWT (no external dependency). Secret comes from JWT_SECRET.
 * The fallback below is DEV-ONLY so the assignment runs out of the box;
 * production must set JWT_SECRET to a long random value.
 */
const SECRET = process.env.JWT_SECRET || 'dev-only-secret-change-me-in-production';
if (!process.env.JWT_SECRET) console.warn('[auth] JWT_SECRET not set - using DEV-ONLY fallback secret. Set JWT_SECRET in production.');

const b64url = (buf: Buffer | string) => Buffer.from(buf).toString('base64url');
export function signToken(payload: Record<string, unknown>, ttlSeconds = 7 * 24 * 3600): string {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + ttlSeconds }));
  const sig = crypto.createHmac('sha256', SECRET).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}
export function verifyToken(token: string): { sub: number; email: string } | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  const expected = crypto.createHmac('sha256', SECRET).update(`${header}.${body}`).digest('base64url');
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch { return null; }
}
