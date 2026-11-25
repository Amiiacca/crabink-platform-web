/**
 * CrabInk MongoDB (Mongoose) connection + NoSQL operator-injection guard.
 *
 * Constitution Rule 3:
 *   - MongoDB holds portfolio/showcase content only — never authoritative order
 *     state or payment flags (those live in PostgreSQL).
 *   - Untrusted input containing `$`-prefixed or dotted keys is REJECTED (422),
 *     not silently stripped, before it can reach any query.
 *   - Defense in depth: `sanitizeFilter` wraps any operator object that slips
 *     into a filter in `$eq`, and `strictQuery` drops unknown filter paths.
 */

import mongoose from 'mongoose';

const MAX_INPUT_DEPTH = 32;
// Keys that enable prototype pollution when merged into objects.
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

mongoose.set('strictQuery', true);
mongoose.set('sanitizeFilter', true);

export async function connectMongo(uri = process.env.MONGODB_URI) {
  if (!uri) {
    throw new Error('MONGODB_URI is not set');
  }
  if (mongoose.connection.readyState === 1) {
    return mongoose.connection;
  }

  mongoose.connection.on('error', (err) => {
    console.error('[mongodb] connection error:', err.message);
  });

  await mongoose.connect(uri, {
    serverSelectionTimeoutMS: 5_000,
    maxPoolSize: 10,
    // Build indexes via migrations/ops in production, not on app boot.
    autoIndex: process.env.NODE_ENV !== 'production',
  });
  return mongoose.connection;
}

export async function pingMongo() {
  if (mongoose.connection.readyState !== 1) {
    throw new Error('MongoDB not connected');
  }
  await mongoose.connection.db.admin().ping();
  return true;
}

export async function closeMongo() {
  await mongoose.disconnect();
}

/**
 * Walk untrusted input and return the first offending key path, or null.
 * Offending keys: `$`-prefixed (operators), dotted (path traversal), bracket
 * syntax smuggling an operator (`a[$ne]`), and prototype-pollution keys.
 *
 * @param {unknown} value
 * @param {string} path
 * @param {number} depth
 * @returns {{ path: string, issue: string } | null}
 */
export function findForbiddenKey(value, path = 'payload', depth = 0) {
  if (value === null || typeof value !== 'object') return null;

  if (depth > MAX_INPUT_DEPTH) {
    return { path, issue: `Nesting exceeds maximum depth of ${MAX_INPUT_DEPTH}` };
  }

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = findForbiddenKey(value[i], `${path}[${i}]`, depth + 1);
      if (hit) return hit;
    }
    return null;
  }

  for (const key of Object.keys(value)) {
    if (key.startsWith('$') || key.includes('[$')) {
      return { path: `${path}.${key}`, issue: 'Operator keys ($-prefixed) are not allowed' };
    }
    if (key.includes('.')) {
      return { path: `${path}.${key}`, issue: 'Dotted keys are not allowed' };
    }
    if (PROTOTYPE_KEYS.has(key)) {
      return { path: `${path}.${key}`, issue: 'Reserved key is not allowed' };
    }
    const hit = findForbiddenKey(value[key], `${path}.${key}`, depth + 1);
    if (hit) return hit;
  }
  return null;
}

/**
 * Express middleware: reject requests whose body, query string, or route params
 * contain forbidden keys. Mount AFTER body parsing. Never mutates the request
 * (req.query is a read-only getter in Express 5).
 */
export function rejectMongoOperators(req, _res, next) {
  const sources = [
    ['body', req.body],
    ['query', req.query],
    ['params', req.params],
  ];

  for (const [name, value] of sources) {
    const hit = findForbiddenKey(value, name);
    if (hit) {
      const err = new Error('Request contains disallowed keys.');
      err.statusCode = 422;
      err.code = 'VALIDATION_ERROR';
      err.details = [{ field: hit.path, issue: hit.issue }];
      return next(err);
    }
  }
  return next();
}
