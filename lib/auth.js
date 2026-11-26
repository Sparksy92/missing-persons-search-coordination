/**
 * Authentication helpers: scrypt password hashing, session cookie parsing,
 * origin/CSRF checks for state-changing requests, and a small in-memory
 * rate limiter. Zero external dependencies.
 */
import { scryptSync, randomBytes, timingSafeEqual } from 'node:crypto';

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LEN = 64;

export function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  const hash = scryptSync(password, salt, KEY_LEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return { salt, hash: hash.toString('hex') };
}

export function verifyPassword(password, salt, expectedHex) {
  const hash = scryptSync(password, salt, KEY_LEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  const expected = Buffer.from(expectedHex, 'hex');
  return hash.length === expected.length && timingSafeEqual(hash, expected);
}

export const SESSION_COOKIE = 'mpa_session';

export function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

export function sessionTokenFrom(req) {
  return parseCookies(req.headers.cookie || '')[SESSION_COOKIE] || null;
}

export function sessionCookie(token, { secure, maxAgeSec = 12 * 3600 } = {}) {
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSec}`
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function clearCookie({ secure } = {}) {
  const parts = [`${SESSION_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function isSecureRequest(req) {
  if (req.socket?.encrypted) return true;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (proto === 'https') return true;
  try {
    const visitor = JSON.parse(req.headers['cf-visitor'] || '{}');
    if (visitor.scheme === 'https') return true;
  } catch { /* ignore */ }
  return false;
}

/**
 * CSRF defense-in-depth: for state-changing requests that carry a session
 * cookie, if an Origin or Referer header is present its host must match the
 * Host header. Combined with SameSite=Lax this blocks cross-site POSTs.
 */
export function originAllowed(req) {
  const host = req.headers.host;
  if (!host) return false;
  const source = req.headers.origin || req.headers.referer;
  if (!source) return true; // non-browser client; SameSite cookie still applies
  try {
    const url = new URL(source);
    return url.host === host;
  } catch {
    return false;
  }
}

/** Simple fixed-window rate limiter keyed by arbitrary string. */
export class RateLimiter {
  constructor() {
    this.hits = new Map();
  }

  /** @returns {boolean} true if the request is allowed */
  allow(key, limit, windowMs) {
    const ts = Date.now();
    let entry = this.hits.get(key);
    if (!entry || entry.reset < ts) {
      entry = { count: 0, reset: ts + windowMs };
      this.hits.set(key, entry);
    }
    entry.count += 1;
    if (this.hits.size > 10000) this.sweep(ts);
    return entry.count <= limit;
  }

  sweep(ts) {
    for (const [k, v] of this.hits) if (v.reset < ts) this.hits.delete(k);
  }
}

export function clientIp(req) {
  // Only trust Cloudflare's header when the peer looks like a tunnel;
  // otherwise use the socket address. X-Forwarded-For is spoofable, so we
  // prefer cf-connecting-ip which Cloudflare sets and overwrites.
  const cf = req.headers['cf-connecting-ip'];
  if (cf && /^[0-9a-fA-F:.]{3,45}$/.test(cf)) return cf;
  return req.socket?.remoteAddress || 'unknown';
}
