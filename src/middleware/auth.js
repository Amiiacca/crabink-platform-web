/**
 * CrabInk session authentication.
 *
 * Constitution Rule 4 / OpenAPI `cookieAuth`:
 *   - Session lives in the `crabink_session` cookie, always set with
 *     HttpOnly; Secure; SameSite=Strict; Path=/.
 *   - Token = "v1.<base64url(payload)>.<base64url(HMAC-SHA256)>" signed with
 *     SESSION_SECRET via node:crypto (no JWT dependency). Verified with a
 *     constant-time comparison.
 *   - On every authenticated request the user is re-loaded from PostgreSQL
 *     (parameterized), so deactivated / deleted users lose access immediately.
 *   - `req.user.id` is the ONLY source for acting-user identity downstream.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { query } from '../config/postgres.js';
import { forbidden, unauthorized } from './errorHandler.js';

export const SESSION_COOKIE_NAME = 'crabink_session'; // fixed by docs/openapi.json
const TOKEN_VERSION = 'v1';
const DEFAULT_TTL_SECONDS = 8 * 60 * 60;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function getSecret() {
  const secret = process.env.SESSION_SECRET;
  if (!secret || Buffer.byteLength(secret, 'utf8') < 32) {
    throw new Error('SESSION_SECRET must be set and at least 32 bytes long');
  }
  return secret;
}

function getTtlSeconds() {
  const ttl = Number.parseInt(process.env.SESSION_TTL_SECONDS ?? '', 10);
  return Number.isInteger(ttl) && ttl > 0 ? ttl : DEFAULT_TTL_SECONDS;
}

/** Call at startup so a missing/weak secret fails fast instead of on first login. */
export function assertAuthConfig() {
  getSecret();
}

function sign(data) {
  return createHmac('sha256', getSecret()).update(data).digest('base64url');
}

/**
 * @param {string} userId
 * @returns {{ token: string, maxAgeMs: number }}
 */
export function createSessionToken(userId) {
  if (!UUID_REGEX.test(userId)) throw new TypeError('userId must be a UUID');
  const now = Math.floor(Date.now() / 1000);
  const ttl = getTtlSeconds();
  const payload = Buffer.from(
    JSON.stringify({ sub: userId, iat: now, exp: now + ttl, jti: randomBytes(12).toString('base64url') }),
  ).toString('base64url');
  const body = `${TOKEN_VERSION}.${payload}`;
  return { token: `${body}.${sign(body)}`, maxAgeMs: ttl * 1000 };
}

/**
 * Returns the verified payload, or null for ANY malformed / tampered / expired token.
 * @param {unknown} token
 */
export function verifySessionToken(token) {
  if (typeof token !== 'string' || token.length > 1024) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== TOKEN_VERSION) return null;

  const expected = Buffer.from(sign(`${parts[0]}.${parts[1]}`));
  const actual = Buffer.from(parts[2]);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;

  let payload;
  try {
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  const now = Math.floor(Date.now() / 1000);
  if (
    !payload
    || typeof payload.sub !== 'string'
    || !UUID_REGEX.test(payload.sub)
    || !Number.isInteger(payload.exp)
    || payload.exp <= now
    || !Number.isInteger(payload.iat)
    || payload.iat > now + 60
  ) {
    return null;
  }
  return payload;
}

const baseCookieOptions = Object.freeze({
  httpOnly: true,
  secure: true, // browsers treat http://localhost as a secure context, so dev still works
  sameSite: 'strict',
  path: '/',
});

/** Issue the session cookie (for use by future login/register handlers). */
export function setSessionCookie(res, userId) {
  const { token, maxAgeMs } = createSessionToken(userId);
  res.cookie(SESSION_COOKIE_NAME, token, { ...baseCookieOptions, maxAge: maxAgeMs });
}

/** Expire the session cookie (logout / invalid session). */
export function clearSessionCookie(res) {
  res.clearCookie(SESSION_COOKIE_NAME, baseCookieOptions);
}

async function loadUser(userId) {
  const { rows } = await query(
    `SELECT id, email, username, display_name, role, is_active, created_at, updated_at
       FROM users
      WHERE id = $1`,
    [userId],
  );
  const row = rows[0];
  if (!row) return null;
  return Object.freeze({
    id: row.id,
    email: row.email,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    isActive: row.is_active,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

async function resolveUser(req, res) {
  const token = req.cookies?.[SESSION_COOKIE_NAME];
  if (!token) return null;

  const payload = verifySessionToken(token);
  if (!payload) {
    clearSessionCookie(res);
    return null;
  }
  const user = await loadUser(payload.sub);
  if (!user || !user.isActive) {
    clearSessionCookie(res);
    return null;
  }
  return { user, session: Object.freeze({ issuedAt: payload.iat, expiresAt: payload.exp }) };
}

/** Require a valid session → sets req.user, or 401. */
export async function requireAuth(req, res, next) {
  const resolved = await resolveUser(req, res);
  if (!resolved) return next(unauthorized());
  req.user = resolved.user;
  req.session = resolved.session;
  return next();
}

/** Attach req.user when a valid session exists; otherwise continue anonymously. */
export async function optionalAuth(req, res, next) {
  const resolved = await resolveUser(req, res);
  if (resolved) {
    req.user = resolved.user;
    req.session = resolved.session;
  }
  return next();
}

/**
 * Function-level authorization by role. Use after requireAuth.
 * `BOTH` satisfies either CLIENT or ARTIST.
 *
 *   router.post('/api/tiers', requireAuth, requireRole('ARTIST'), handler)
 */
export function requireRole(...allowed) {
  const allowedSet = new Set(allowed);
  return (req, _res, next) => {
    if (!req.user) return next(unauthorized());
    const { role } = req.user;
    const ok = allowedSet.has(role)
      || (role === 'BOTH' && (allowedSet.has('CLIENT') || allowedSet.has('ARTIST')));
    return ok ? next() : next(forbidden());
  };
}
