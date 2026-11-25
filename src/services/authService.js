/**
 * CrabInk Authentication Service.
 *
 * Constitution Rule 4: bcrypt with cost >= 12 (enforced at runtime and by the
 *   `chk_users_password_bcrypt_cost12` CHECK constraint).
 * Constitution Rule 3: every query is static SQL text with bound parameters.
 *
 * Password pre-hashing: bcrypt silently ignores input past 72 bytes, but the
 * contract allows passwords up to 128 characters (up to 512 UTF-8 bytes). To
 * make every byte count, the password is first reduced to a fixed 44-byte
 * base64 SHA-256 digest, then bcrypt-hashed. (base64 avoids the NUL-byte
 * truncation issue of feeding raw digests to bcrypt.)
 */

import { createHash, randomBytes } from 'node:crypto';
import bcrypt from 'bcrypt';
import { query } from '../config/postgres.js';
import { conflict, forbidden, unauthorized } from '../middleware/errorHandler.js';
import { serializeUser } from './serializers.js';

const MIN_BCRYPT_COST = 12;
const PUBLIC_ROLES = new Set(['CLIENT', 'ARTIST', 'BOTH']);

function bcryptCost() {
  const configured = Number.parseInt(process.env.BCRYPT_COST ?? '', 10);
  return Number.isInteger(configured) && configured >= MIN_BCRYPT_COST && configured <= 15
    ? configured
    : MIN_BCRYPT_COST;
}

function prehash(password) {
  return createHash('sha256').update(password.normalize('NFKC'), 'utf8').digest('base64');
}

export async function hashPassword(password) {
  return bcrypt.hash(prehash(password), bcryptCost());
}

export async function verifyPassword(password, hash) {
  return bcrypt.compare(prehash(password), hash);
}

// A real cost-12 hash of random bytes, built once, so a login for an unknown
// email costs the same bcrypt work as one for a known email (no enumeration
// via timing).
let dummyHashPromise = null;
function dummyHash() {
  dummyHashPromise ??= bcrypt.hash(randomBytes(32).toString('base64'), bcryptCost());
  return dummyHashPromise;
}

const canonicalEmail = (email) => email.trim().toLowerCase();

/**
 * POST /api/auth/register
 * @returns {Promise<object>} serialized `User`
 */
export async function registerUser({ email, username, displayName, password, role = 'CLIENT' }) {
  // Public registration can never mint ADMIN (contract + defense in depth).
  if (!PUBLIC_ROLES.has(role)) {
    throw forbidden('This role cannot be self-assigned.');
  }

  const passwordHash = await hashPassword(password);

  try {
    const { rows } = await query(
      `INSERT INTO users (email, username, display_name, password_hash, role)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, email, username, display_name, role, is_active, created_at, updated_at`,
      [canonicalEmail(email), username.trim(), displayName.trim(), passwordHash, role],
    );
    return serializeUser(rows[0]);
  } catch (err) {
    // uq_users_email, uq_users_username, uq_users_username_lower
    if (err?.code === '23505') {
      throw conflict('An account with that email or username already exists.');
    }
    throw err;
  }
}

/**
 * POST /api/auth/login
 * @returns {Promise<object>} serialized `User`
 */
export async function loginUser({ email, password }) {
  const { rows } = await query(
    `SELECT id, email, username, display_name, password_hash, role, is_active, created_at, updated_at
       FROM users
      WHERE email = $1`,
    [canonicalEmail(email)],
  );
  const row = rows[0];

  if (!row) {
    await bcrypt.compare(prehash(password), await dummyHash());
    throw unauthorized('Invalid email or password.');
  }

  if (!(await verifyPassword(password, row.password_hash))) {
    throw unauthorized('Invalid email or password.');
  }

  // Only disclosed after a correct password, so it doesn't aid enumeration.
  if (!row.is_active) {
    throw forbidden('This account has been deactivated.');
  }

  return serializeUser(row);
}
