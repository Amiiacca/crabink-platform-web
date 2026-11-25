/**
 * CrabInk PostgreSQL access layer.
 *
 * Constitution Rule 3:
 *   - Every query goes through `query()` / `client.query()` with bound
 *     parameters ($1..$n). The `sql` tagged template builds those for you, so
 *     interpolated values can never become SQL text.
 *   - Financial / order state changes MUST use `withTransaction()`, which pins a
 *     single client, wraps work in BEGIN/COMMIT, and rolls back on any error so
 *     CHECK / FK constraint violations never leave partial writes.
 */

import pg from 'pg';

const { Pool } = pg;

// Fixed BEGIN statements keyed by isolation level / access mode (no SQL assembly).
const BEGIN_STATEMENTS = new Map([
  ['READ COMMITTED|rw', 'BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE'],
  ['READ COMMITTED|ro', 'BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY'],
  ['REPEATABLE READ|rw', 'BEGIN ISOLATION LEVEL REPEATABLE READ READ WRITE'],
  ['REPEATABLE READ|ro', 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'],
  ['SERIALIZABLE|rw', 'BEGIN ISOLATION LEVEL SERIALIZABLE READ WRITE'],
  ['SERIALIZABLE|ro', 'BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY'],
]);
// 40001 serialization_failure, 40P01 deadlock_detected — safe to retry whole tx
const RETRYABLE_TX_CODES = new Set(['40001', '40P01']);

let pool = null;

/**
 * Lazily create the shared pool. Connection details come from DATABASE_URL
 * (sslmode etc. may be specified in the URL).
 */
export function getPool() {
  if (pool) return pool;

  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL is not set');
  }

  pool = new Pool({
    connectionString,
    max: Number.parseInt(process.env.PG_POOL_MAX ?? '10', 10),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    // Server-side guards against runaway queries / abandoned transactions
    statement_timeout: 10_000,
    idle_in_transaction_session_timeout: 15_000,
    application_name: 'crabink-api',
  });

  // An idle client erroring (e.g. DB restart) must not crash the process.
  pool.on('error', (err) => {
    console.error('[postgres] idle client error:', err.code ?? '', err.message);
  });

  return pool;
}

function assertParameterized(text, params) {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new TypeError('SQL text must be a non-empty string');
  }
  if (!Array.isArray(params)) {
    throw new TypeError('SQL parameters must be passed as an array (use $1..$n placeholders)');
  }
}

/**
 * Tagged template that turns interpolations into bound parameters.
 *
 *   const q = sql`SELECT id FROM users WHERE email = ${email} AND is_active = ${true}`;
 *   // => { text: 'SELECT id FROM users WHERE email = $1 AND is_active = $2', values: [email, true] }
 *
 * Interpolated values are ALWAYS parameters — identifiers (table/column names)
 * cannot be injected this way, by design.
 */
export function sql(strings, ...values) {
  let text = strings[0];
  for (let i = 0; i < values.length; i += 1) {
    text += `$${i + 1}${strings[i + 1]}`;
  }
  return Object.freeze({ text, values });
}

function normalize(textOrQuery, params) {
  if (textOrQuery && typeof textOrQuery === 'object' && 'text' in textOrQuery) {
    return { text: textOrQuery.text, values: textOrQuery.values ?? [] };
  }
  return { text: textOrQuery, values: params };
}

/**
 * Run a single parameterized query on the pool.
 * Accepts either (text, params[]) or a `sql` tagged-template result.
 *
 * @param {string | {text: string, values: unknown[]}} textOrQuery
 * @param {unknown[]} [params=[]]
 * @returns {Promise<import('pg').QueryResult>}
 */
export async function query(textOrQuery, params = []) {
  const { text, values } = normalize(textOrQuery, params);
  assertParameterized(text, values);
  return getPool().query({ text, values });
}

/**
 * Wraps a pg PoolClient so callers inside a transaction get the same
 * parameterization guard and cannot accidentally release/commit it.
 */
function wrapClient(client) {
  return Object.freeze({
    query(textOrQuery, params = []) {
      const { text, values } = normalize(textOrQuery, params);
      assertParameterized(text, values);
      return client.query({ text, values });
    },
  });
}

/**
 * Run `work(tx)` inside a single-connection transaction.
 *
 *   const order = await withTransaction(async (tx) => {
 *     const { rows } = await tx.query(
 *       'SELECT * FROM commission_orders WHERE id = $1 FOR UPDATE', [orderId]);
 *     ...
 *     return rows[0];
 *   }, { isolationLevel: 'SERIALIZABLE', maxRetries: 2 });
 *
 * - COMMIT on success, ROLLBACK on any thrown error (constraint violations
 *   included) — the original error is rethrown for errorHandler to map.
 * - `maxRetries` re-runs the whole callback on serialization failures /
 *   deadlocks. Only use it when `work` has no external side effects.
 *
 * @template T
 * @param {(tx: {query: typeof query}) => Promise<T>} work
 * @param {{isolationLevel?: 'READ COMMITTED'|'REPEATABLE READ'|'SERIALIZABLE', readOnly?: boolean, maxRetries?: number}} [options]
 * @returns {Promise<T>}
 */
export async function withTransaction(work, options = {}) {
  const { isolationLevel = 'READ COMMITTED', readOnly = false, maxRetries = 0 } = options;

  if (typeof work !== 'function') {
    throw new TypeError('withTransaction requires a callback');
  }
  const beginSql = BEGIN_STATEMENTS.get(`${isolationLevel}|${readOnly ? 'ro' : 'rw'}`);
  if (!beginSql) {
    throw new TypeError(`Unsupported isolation level: ${isolationLevel}`);
  }

  for (let attempt = 0; ; attempt += 1) {
    const client = await getPool().connect();
    let releaseError;
    try {
      await client.query(beginSql);
      const result = await work(wrapClient(client));
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackErr) {
        // Connection is in an unknown state — destroy it rather than reuse it.
        releaseError = rollbackErr;
      }
      if (RETRYABLE_TX_CODES.has(err.code) && attempt < maxRetries && !releaseError) {
        continue;
      }
      throw err;
    } finally {
      client.release(releaseError);
    }
  }
}

/** Lightweight connectivity probe for readiness checks. */
export async function pingPostgres() {
  await getPool().query('SELECT 1');
  return true;
}

export async function closePostgres() {
  if (pool) {
    const p = pool;
    pool = null;
    await p.end();
  }
}
