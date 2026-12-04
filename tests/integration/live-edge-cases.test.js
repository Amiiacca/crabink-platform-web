/**
 * CrabInk live integration & edge-case audit (runs against a RUNNING server).
 *
 *   node --test tests/integration/live-edge-cases.test.js
 *
 * Env: BASE_URL (default http://localhost:3000); DATABASE_URL / MONGODB_URI /
 * CORS_ORIGIN are read from .env (only used to promote one ADMIN user and to
 * delete this run's data afterwards — values are never printed).
 *
 * Every response from `call()` is checked against docs/openapi.json: the status
 * code must be declared for that operation and the JSON body must match the
 * declared schema (required keys present, no undeclared keys, enums, types).
 *
 * Tests named "[current behavior: GAP-n]" pin behavior still flagged as a
 * known design gap (GAP-1 stateless sessions, GAP-2 no idempotency ledger).
 * Tests named "[fixed: GAP-n]" guard the fixes for the other audit gaps.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import dotenv from 'dotenv';
import pg from 'pg';
import mongoose from 'mongoose';

dotenv.config({ quiet: true });

const BASE = process.env.BASE_URL ?? 'http://localhost:3000';
const ALLOWED_ORIGIN = (process.env.CORS_ORIGIN ?? 'http://localhost:3001').split(',')[0].trim();
const RUN = Date.now().toString(36);
const PASSWORD = 'Crabink-Audit-Passw0rd!';
// Metadata of a demo card entered for one top-up (its number and CVV never leave the browser).
const TOP_UP_CARD = { cardType: 'DEBIT', brand: 'VISA', last4: '4242', expMonth: 12, expYear: new Date().getUTCFullYear() + 3 };

// ---------------------------------------------------------------------------
// OpenAPI contract checker
// ---------------------------------------------------------------------------
const spec = JSON.parse(fs.readFileSync(path.resolve('docs/openapi.json'), 'utf8'));

function deref(obj) {
  let o = obj;
  while (o && o.$ref) {
    const parts = o.$ref.replace('#/', '').split('/');
    o = parts.reduce((acc, k) => acc[k], spec);
  }
  return o;
}

function norm(schema) {
  const s = deref(schema);
  if (!s.allOf) return { ...s, nullable: schema.nullable ?? s.nullable };
  const parts = s.allOf.map(norm);
  if (parts.length === 1) return { ...parts[0], nullable: schema.nullable ?? s.nullable };
  return {
    type: 'object',
    properties: Object.assign({}, ...parts.map((p) => p.properties ?? {})),
    required: parts.flatMap((p) => p.required ?? []),
    additionalProperties: parts.some((p) => p.additionalProperties === false) ? false : undefined,
  };
}

function shapeErrors(value, schema, where = '$', errs = []) {
  const s = norm(schema);
  if (value === null) {
    if (!s.nullable) errs.push(`${where}: null but not nullable`);
    return errs;
  }
  if (s.type === 'array') {
    if (!Array.isArray(value)) errs.push(`${where}: expected array`);
    else value.forEach((v, i) => shapeErrors(v, s.items, `${where}[${i}]`, errs));
    return errs;
  }
  if (s.properties) {
    if (typeof value !== 'object' || Array.isArray(value)) return errs.concat(`${where}: expected object`);
    for (const k of s.required ?? []) if (!(k in value)) errs.push(`${where}.${k}: missing (required)`);
    for (const [k, v] of Object.entries(value)) {
      if (!s.properties[k]) {
        if (s.additionalProperties === false) errs.push(`${where}.${k}: not declared in contract`);
      } else {
        shapeErrors(v, s.properties[k], `${where}.${k}`, errs);
      }
    }
    return errs;
  }
  if (s.enum && !s.enum.includes(value)) errs.push(`${where}: ${JSON.stringify(value)} not in enum`);
  if (s.type === 'integer' && !Number.isInteger(value)) errs.push(`${where}: expected integer`);
  if (s.type === 'boolean' && typeof value !== 'boolean') errs.push(`${where}: expected boolean`);
  if (s.type === 'string' && typeof value !== 'string') errs.push(`${where}: expected string`);
  return errs;
}

/** "POST /api/orders/{id}/pay-deposit" → asserts status is declared and body matches. */
function assertContract(op, res) {
  const [method, oasPath] = op.split(' ');
  const operation = spec.paths[oasPath]?.[method.toLowerCase()];
  assert.ok(operation, `operation not in contract: ${op}`);
  const declared = operation.responses[String(res.status)];
  assert.ok(declared, `${op} returned undeclared status ${res.status}: ${res.text.slice(0, 200)}`);
  const declaredContent = deref(declared).content ?? {};
  const content = declaredContent['application/json'];
  const binaryTypes = Object.keys(declaredContent).filter((t) => t !== 'application/json');
  if (!content && binaryTypes.length > 0) {
    const type = (res.headers?.get('content-type') ?? '').split(';')[0].trim();
    assert.ok(binaryTypes.includes(type), `${op} ${res.status}: content-type ${type} not declared (${binaryTypes.join(', ')})`);
    assert.ok(res.bytes?.length > 0, `${op} ${res.status}: expected a non-empty body`);
  } else if (content) {
    assert.ok(res.json !== null, `${op} ${res.status}: expected JSON body`);
    const errs = shapeErrors(res.json, content.schema);
    assert.deepEqual(errs, [], `${op} ${res.status} body violates contract`);
  } else {
    assert.equal(res.text, '', `${op} ${res.status}: expected empty body`);
  }
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------
async function raw(method, urlPath, { cookie, body, rawBody, headers = {} } = {}) {
  const hasBody = body !== undefined || rawBody !== undefined;
  const res = await fetch(BASE + urlPath, {
    method,
    headers: {
      ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
      ...headers,
    },
    body: rawBody ?? (body !== undefined ? JSON.stringify(body) : undefined),
  });
  const bytes = Buffer.from(await res.arrayBuffer());
  const text = bytes.toString('utf8');
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
  return { status: res.status, json, text, bytes, headers: res.headers };
}

/** Contract-checked call. `op` is the OpenAPI operation, e.g. 'GET /api/orders/{id}'. */
async function call(op, urlPath, opts) {
  const res = await raw(op.split(' ')[0], urlPath, opts);
  assertContract(op, res);
  return res;
}

function sessionCookie(res) {
  const c = res.headers.getSetCookie().find((h) => h.startsWith('crabink_session='));
  return c ? c.split(';')[0] : null;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
const U = {}; // role -> { id, cookie, username }
let db;
let tierMain; // 10001 cents, max 2 revisions
let tierMin;  // 100 cents (minimum)
const SECRET_KEY = `deliverables/audit-${RUN}/master.png`;
const SECRET_SHA = 'b'.repeat(64);

/** Public sign-up always creates a CLIENT; `role` (if given) is sent as-is. */
async function register(key, role) {
  const username = `audit_${key.toLowerCase()}_${RUN}`;
  const res = await call('POST /api/auth/register', '/api/auth/register', {
    body: { email: `${username}@example.com`, username, displayName: `Audit ${key}`, password: PASSWORD, ...(role ? { role } : {}) },
  });
  assert.equal(res.status, 201, res.text);
  assert.equal(res.json.user.role, 'CLIENT');
  U[key] = { id: res.json.user.id, cookie: sessionCookie(res), username, setCookie: res.headers.getSetCookie().join('; ') };
}

/** Artist onboarding: POST /api/artists sets the role to BOTH, or ARTIST when sellerOnly. */
async function onboard(key, sellerOnly) {
  const body = { bio: `Audit ${key}`, showcase: { mediums: ['ink'] }, ...(sellerOnly === undefined ? {} : { sellerOnly }) };
  const p = await call('POST /api/artists', '/api/artists', { cookie: U[key].cookie, body });
  assert.equal(p.status, 201, p.text);
}
const roleOf = async (key) => (await call('GET /api/auth/me', '/api/auth/me', { cookie: U[key].cookie })).json.user.role;

async function newOrder(tier, cookie = U.CLIENT.cookie) {
  const res = await call('POST /api/orders', '/api/orders', { cookie, body: { tierId: tier.id, briefSummary: `Audit order ${RUN} ${Math.random()}` } });
  assert.equal(res.status, 201, res.text);
  return res.json;
}
const pay = (kind, id, ref, cookie = U.CLIENT.cookie, extra = {}) =>
  call(`POST /api/orders/{id}/pay-${kind}`, `/api/orders/${id}/pay-${kind}`, { cookie, body: { paymentReference: ref, ...extra } });
const post = (id, sub, body, cookie) => call(`POST /api/orders/{id}/${sub}`, `/api/orders/${id}/${sub}`, { cookie, body });
const transition = (id, action, cookie) => call('PATCH /api/orders/{id}', `/api/orders/${id}`, { cookie, body: { action } });
const getOrder = (id, cookie) => call('GET /api/orders/{id}', `/api/orders/${id}`, { cookie });
const getDeliv = (id, cookie, q = '') => call('GET /api/orders/{id}/deliverable', `/api/orders/${id}/deliverable${q}`, { cookie });
const deliverable = (key = SECRET_KEY) => ({ watermarkPreviewUrl: 'https://cdn.example.com/wm.png', finalAssetKey: key, finalFileSha256: SECRET_SHA });
const postSketch = (id) => post(id, 'updates', { updateType: 'SKETCH', notes: 'Composition sketch', previewAssetUrl: 'https://cdn.example.com/s.png' }, U.ARTIST.cookie);
const resolve = (id, body, cookie = U.ADMIN.cookie) => call('PATCH /api/orders/{id}/dispute', `/api/orders/${id}/dispute`, { cookie, body });
const openDispute = (id, cookie = U.CLIENT.cookie) => post(id, 'dispute', { reasonCode: 'QUALITY_MISMATCH', details: 'Work does not match the brief.' }, cookie);

const randomRef = () => `pi_${Math.random().toString(36).slice(2, 10)}`;

/** Sketch-first: the artist posts the initial sketch, then the deposit moves the order to IN_PROGRESS. */
async function inProgressOrder(tier = tierMain, cookie = U.CLIENT.cookie) {
  const o = await newOrder(tier, cookie);
  assert.equal((await postSketch(o.id)).status, 201);
  const paid = await pay('deposit', o.id, randomRef(), cookie);
  assert.equal(paid.status, 200, paid.text);
  assert.equal(paid.json.status, 'IN_PROGRESS');
  return o;
}

/**
 * Orders paid before the sketch-first workflow still sit in SKETCH_REVIEW
 * (deposit paid, sketch not yet approved). New orders never reach it, so the
 * suite recreates that legacy state in the database for its own order.
 */
async function legacySketchReviewOrder({ withSketch = true } = {}) {
  const o = await inProgressOrder();
  if (!withSketch) await db.query('DELETE FROM order_updates WHERE order_id = $1', [o.id]);
  await db.query(
    "UPDATE commission_orders SET status = 'SKETCH_REVIEW', sketch_approved = FALSE, sketch_approved_at = NULL WHERE id = $1",
    [o.id],
  );
  return o;
}

/** New order disputed at a given stage: 'sketch' (legacy SKETCH_REVIEW) or 'delivered' (AWAITING_FINAL_PAYMENT). */
async function disputedOrder(stage) {
  let o;
  if (stage === 'sketch') {
    o = await legacySketchReviewOrder();
  } else {
    o = await inProgressOrder();
    assert.equal((await post(o.id, 'deliverable', deliverable(`deliverables/audit-${RUN}/${o.id}.png`), U.ARTIST.cookie)).status, 201);
  }
  assert.equal((await openDispute(o.id)).status, 201);
  return o;
}

before(async () => {
  const ping = await raw('GET', '/api/tiers?limit=1').catch(() => null);
  assert.ok(ping, `server not reachable at ${BASE}`);
  assert.notEqual(ping.status, 429,
    'API rate limit hit (300 req / 15 min per IP; this suite uses ~200). Restart the server (limiter is in memory) or wait 15 min.');
  assert.equal(ping.status, 200, `unexpected status ${ping.status} from ${BASE}`);

  db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();

  // Everyone signs up as CLIENT; roles come from onboarding (ARTIST/ARTIST2 seller-only,
  // OUTSIDER buys and sells as BOTH). ADMIN can only be granted in the database.
  await register('CLIENT');
  await register('ARTIST');
  await register('OUTSIDER');
  await register('ADMIN', 'CLIENT');
  await register('ARTIST2');
  await db.query('UPDATE users SET role = $1 WHERE id = $2', ['ADMIN', U.ADMIN.id]);

  await onboard('ARTIST', true);
  await onboard('ARTIST2', true);
  await onboard('OUTSIDER');
  assert.deepEqual([await roleOf('ARTIST'), await roleOf('ARTIST2'), await roleOf('OUTSIDER')], ['ARTIST', 'ARTIST', 'BOTH']);
  const mk = async (basePriceCents) => {
    const r = await call('POST /api/tiers', '/api/tiers', {
      cookie: U.ARTIST.cookie,
      body: { title: `Audit tier ${basePriceCents}`, description: 'Audit tier', mediumSummary: 'Ink', basePriceCents, estimatedTurnaroundDays: 10, updateIntervalDays: 3, maxRevisions: 2 },
    });
    assert.equal(r.status, 201, r.text);
    return r.json;
  };
  tierMain = await mk(10001);
  tierMin = await mk(100);
});

after(async () => {
  if (!db) return;
  const ids = Object.values(U).map((u) => u.id);
  try {
    await db.query('BEGIN');
    // Ledger rows RESTRICT deleting their users and orders, so they go first.
    await db.query('DELETE FROM wallet_transactions WHERE user_id = ANY($1::uuid[]) OR order_id IN (SELECT id FROM commission_orders WHERE client_id = ANY($1::uuid[]) OR artist_id = ANY($1::uuid[]))', [ids]);
    await db.query('DELETE FROM user_wallets WHERE user_id = ANY($1::uuid[])', [ids]);
    await db.query('DELETE FROM disputes WHERE order_id IN (SELECT id FROM commission_orders WHERE client_id = ANY($1::uuid[]) OR artist_id = ANY($1::uuid[]))', [ids]);
    await db.query('DELETE FROM commission_orders WHERE client_id = ANY($1::uuid[]) OR artist_id = ANY($1::uuid[])', [ids]);
    await db.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [ids]);
    await db.query('COMMIT');
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  } finally {
    await db.end();
  }
  await mongoose.connect(process.env.MONGODB_URI);
  await mongoose.connection.collection('artist_showcases').deleteMany({ postgresUserId: { $in: ids } });
  await mongoose.disconnect();
});

// ===========================================================================
describe('1. Contract & DTO parity', () => {
  it('contract checker itself rejects undeclared statuses, extra keys, missing keys and bad enums', () => {
    const fake = (status, json) => ({ status, json, text: JSON.stringify(json) });
    const err = { error: { code: 'X', message: 'y' } };
    assert.throws(() => assertContract('GET /api/orders/{id}', fake(418, err)), /undeclared status/);
    assert.throws(() => assertContract('GET /api/orders/{id}', fake(403, { error: { code: 'X', message: 'y', stack: 'leak' } })), /stack: not declared/);
    assert.throws(() => assertContract('GET /api/auth/me', fake(200, { user: { id: 'x' } })), /missing \(required\)/);
    assert.throws(() => assertContract('GET /api/auth/me', fake(200, { user: {
      id: 'x', email: 'e', username: 'u', displayName: 'd', role: 'ROOT', isActive: true, createdAt: 'c', updatedAt: 'u' } })), /not in enum/);
    assert.doesNotThrow(() => assertContract('GET /api/orders/{id}', fake(403, err)));
  });

  it('auth DTOs and cookie flags match the contract', async () => {
    assert.match(U.CLIENT.setCookie, /HttpOnly/i);
    assert.match(U.CLIENT.setCookie, /Secure/i);
    assert.match(U.CLIENT.setCookie, /SameSite=Strict/i);
    assert.match(U.CLIENT.setCookie, /Path=\//i);
    const me = await call('GET /api/auth/me', '/api/auth/me', { cookie: U.CLIENT.cookie });
    assert.equal(me.status, 200);
    assert.equal('password_hash' in me.json.user || 'passwordHash' in me.json.user, false);
    await call('GET /api/auth/me', '/api/auth/me'); // 401 envelope checked against ErrorResponse
  });

  it('artist, tier and listing DTOs match the contract', async () => {
    await call('GET /api/artists', '/api/artists?limit=5');
    await call('GET /api/artists/{id}', `/api/artists/${U.ARTIST.id}`);
    await call('GET /api/artists/{id}/tiers', `/api/artists/${U.ARTIST.id}/tiers`);
    await call('GET /api/tiers', `/api/tiers?artistId=${U.ARTIST.id}`);
    await call('GET /api/orders', '/api/orders?role=all', { cookie: U.CLIENT.cookie });
  });

  it('undeclared routes / methods return 404 NOT_FOUND', async () => {
    for (const [m, p] of [['GET', '/health'], ['PUT', `/api/orders/${tierMain.id}`], ['PUT', '/api/tiers'], ['GET', '/api/admin/orders']]) {
      const r = await raw(m, p, { cookie: U.ADMIN.cookie });
      assert.equal(r.status, 404, `${m} ${p}`);
      assert.equal(r.json.error.code, 'NOT_FOUND');
    }
  });
});

// ===========================================================================
describe('2. CORS & browser integration (frontend on CORS_ORIGIN)', () => {
  it('preflight from the allowlisted origin allows credentials + PATCH + Content-Type', async () => {
    const r = await raw('OPTIONS', '/api/orders/x', {
      headers: { Origin: ALLOWED_ORIGIN, 'Access-Control-Request-Method': 'PATCH', 'Access-Control-Request-Headers': 'content-type' },
    });
    assert.equal(r.status, 204);
    assert.equal(r.headers.get('access-control-allow-origin'), ALLOWED_ORIGIN);
    assert.equal(r.headers.get('access-control-allow-credentials'), 'true');
    assert.match(r.headers.get('access-control-allow-methods'), /PATCH/);
    assert.match(r.headers.get('access-control-allow-headers'), /content-type/i);
  });

  it('127.0.0.1 is NOT the same origin as localhost: no ACAO, unsafe request 403', async () => {
    const alt = ALLOWED_ORIGIN.replace('localhost', '127.0.0.1');
    const pre = await raw('OPTIONS', '/api/orders', { headers: { Origin: alt, 'Access-Control-Request-Method': 'POST' } });
    assert.equal(pre.headers.get('access-control-allow-origin'), null);
    const r = await raw('POST', '/api/orders', { cookie: U.CLIENT.cookie, headers: { Origin: alt }, body: { tierId: tierMain.id, briefSummary: 'cross-origin attempt' } });
    assert.equal(r.status, 403);
  });

  it('[fixed: GAP-9] Origin rejection on register/logout is a declared 403', async () => {
    const evil = { Origin: 'https://evil.example' };
    const reg = await call('POST /api/auth/register', '/api/auth/register', {
      headers: evil,
      body: { email: `evil_${RUN}@example.com`, username: `evil_${RUN}`, displayName: 'Evil', password: PASSWORD },
    });
    assert.equal(reg.status, 403);
    assert.equal((await call('POST /api/auth/logout', '/api/auth/logout', { cookie: U.CLIENT.cookie, headers: evil })).status, 403);
  });

  it('[fixed: GAP-8] allowlist falls back to CLIENT_ORIGIN only when CORS_ORIGIN is unset/blank', async () => {
    const { originAllowlistSource, parseAllowedOrigins } = await import('../../src/app.js');
    assert.equal(originAllowlistSource({ CORS_ORIGIN: 'https://a.example', CLIENT_ORIGIN: 'https://b.example' }), 'https://a.example');
    assert.equal(originAllowlistSource({ CORS_ORIGIN: '  ', CLIENT_ORIGIN: 'https://b.example' }), 'https://b.example');
    assert.equal(originAllowlistSource({ CLIENT_ORIGIN: 'https://b.example' }), 'https://b.example');
    assert.deepEqual([...parseAllowedOrigins(originAllowlistSource({ CLIENT_ORIGIN: 'http://localhost:3001' }))], ['http://localhost:3001']);
    assert.throws(() => parseAllowedOrigins(originAllowlistSource({ CLIENT_ORIGIN: '*' })));
    // Both unset → empty allowlist source → startup refuses to run (fail closed).
    assert.equal(originAllowlistSource({}), undefined);
    assert.throws(() => parseAllowedOrigins(''), /CORS_ORIGIN \(or CLIENT_ORIGIN\)/);
  });

  it('[fixed: GAP-10] authenticated traffic is rate-limited per user, anonymous traffic per IP', async () => {
    const quota = (res) => Number(/q=(\d+)/.exec(res.headers.get('ratelimit-policy') ?? '')?.[1]);
    const partition = (res) => /pk=:([^:]+):/.exec(res.headers.get('ratelimit-policy') ?? '')?.[1];
    const anon = await call('GET /api/tiers', '/api/tiers?limit=1');
    const client = await call('GET /api/auth/me', '/api/auth/me', { cookie: U.CLIENT.cookie });
    const artist = await call('GET /api/auth/me', '/api/auth/me', { cookie: U.ARTIST.cookie });
    assert.ok(quota(client) > quota(anon), `user quota ${quota(client)} should exceed anonymous ${quota(anon)}`);
    assert.notEqual(partition(client), partition(artist), 'each user gets an own bucket');
    const forged = await call('GET /api/tiers', '/api/tiers?limit=1', { cookie: 'crabink_session=v1.forged.sig' });
    assert.equal(quota(forged), quota(anon), 'forged cookies fall back to the IP bucket');
  });

  it('CSRF-style text/plain "simple request" is never parsed as JSON (422, no order created)', async () => {
    const before = await call('GET /api/orders', '/api/orders?role=client', { cookie: U.CLIENT.cookie });
    const r = await call('POST /api/orders', '/api/orders', {
      cookie: U.CLIENT.cookie,
      headers: { 'Content-Type': 'text/plain' },
      rawBody: JSON.stringify({ tierId: tierMain.id, briefSummary: 'csrf attempt body' }),
    });
    assert.equal(r.status, 422);
    const afterList = await call('GET /api/orders', '/api/orders?role=client', { cookie: U.CLIENT.cookie });
    assert.equal(afterList.json.pagination.totalItems, before.json.pagination.totalItems);
  });
});

// ===========================================================================
let orderA; // main lifecycle
describe('3. Money, idempotency & concurrency', () => {
  it('50/50 split: odd cent goes to final; minimum price splits 50/50', async () => {
    orderA = await newOrder(tierMain);
    assert.deepEqual([orderA.agreedPriceCents, orderA.depositAmountCents, orderA.finalAmountCents], [10001, 5000, 5001]);
    const m = await newOrder(tierMin);
    assert.deepEqual([m.agreedPriceCents, m.depositAmountCents, m.finalAmountCents], [100, 50, 50]);
  });

  it('two concurrent deposit payments → exactly one 200, one 409', async () => {
    assert.equal((await postSketch(orderA.id)).status, 201); // sketch-first gate
    const rs = await Promise.all([pay('deposit', orderA.id, 'pi_race_1'), pay('deposit', orderA.id, 'pi_race_2')]);
    assert.deepEqual(rs.map((r) => r.status).sort(), [200, 409]);
  });

  it('[current behavior: GAP-2] retrying a deposit with the same idempotencyKey returns 409, not the original 200', async () => {
    const o = await newOrder(tierMain);
    const key = `idem-${RUN}-dep`;
    assert.equal((await postSketch(o.id)).status, 201);
    assert.equal((await pay('deposit', o.id, 'pi_idem', U.CLIENT.cookie, { idempotencyKey: key })).status, 200);
    assert.equal((await pay('deposit', o.id, 'pi_idem', U.CLIENT.cookie, { idempotencyKey: key })).status, 409);
  });

  it('three concurrent REVISION_NOTEs with maxRevisions=2 → exactly two 201, one 409', async () => {
    const rs = await Promise.all([1, 2, 3].map((n) => post(orderA.id, 'updates', { updateType: 'REVISION_NOTE', notes: `rev ${n}` }, U.CLIENT.cookie)));
    assert.deepEqual(rs.map((r) => r.status).sort(), [201, 201, 409]);
    assert.equal((await getOrder(orderA.id, U.CLIENT.cookie)).json.revisionsUsed, 2);
  });
});

// ===========================================================================
describe('4. State machine & deliverable gate', () => {
  it('invalid-state actions on a PENDING_DEPOSIT order return 409', async () => {
    const o = await newOrder(tierMain);
    assert.equal((await pay('deposit', o.id, 'pi_before_sketch')).status, 409); // sketch-first gate
    assert.equal((await post(o.id, 'updates', { updateType: 'WIP_PROGRESS', notes: 'too early' }, U.ARTIST.cookie)).status, 409);
    assert.equal((await post(o.id, 'updates', { updateType: 'REVISION_NOTE', notes: 'too early' }, U.CLIENT.cookie)).status, 409);
    assert.equal((await post(o.id, 'deliverable', deliverable(), U.ARTIST.cookie)).status, 409);
    assert.equal((await transition(o.id, 'APPROVE_SKETCH', U.CLIENT.cookie)).status, 409);
    assert.equal((await pay('final', o.id, 'pi_too_early')).status, 409);
    assert.equal((await post(o.id, 'dispute', { reasonCode: 'OTHER', details: 'Dispute before deposit.' }, U.CLIENT.cookie)).status, 409);
    assert.equal((await transition(o.id, 'CANCEL', U.CLIENT.cookie)).status, 200);
    assert.equal((await transition(o.id, 'CANCEL', U.CLIENT.cookie)).status, 409);
    assert.equal((await post(o.id, 'dispute', { reasonCode: 'OTHER', details: 'Dispute after cancel.' }, U.CLIENT.cookie)).status, 409);
    assert.equal((await pay('deposit', o.id, 'pi_after_cancel')).status, 409);
  });

  it('sketch → deposit (IN_PROGRESS) → deliverable; deliverable twice / pay-final before deliverable rejected', async () => {
    const a = await getOrder(orderA.id, U.CLIENT.cookie);
    assert.deepEqual([a.json.status, a.json.depositPaid, a.json.sketchApproved], ['IN_PROGRESS', true, true]);
    assert.equal((await transition(orderA.id, 'APPROVE_SKETCH', U.CLIENT.cookie)).status, 409); // already accepted by paying
    assert.equal((await post(orderA.id, 'updates', { updateType: 'SKETCH', notes: 'refined sketch', previewAssetUrl: 'https://cdn.example.com/s2.png' }, U.ARTIST.cookie)).status, 201);
    assert.equal((await pay('final', orderA.id, 'pi_no_deliverable')).status, 409);
    assert.equal((await post(orderA.id, 'deliverable', deliverable(), U.ARTIST.cookie)).status, 201);
    assert.equal((await post(orderA.id, 'deliverable', deliverable(), U.ARTIST.cookie)).status, 409);
    assert.equal((await post(orderA.id, 'updates', { updateType: 'WIP_PROGRESS', notes: 'late wip' }, U.ARTIST.cookie)).status, 409);
    assert.equal((await transition(orderA.id, 'CANCEL', U.ARTIST.cookie)).status, 409); // AWAITING_FINAL_PAYMENT
  });

  it('before final payment: no client/admin-visible response contains the final key or hash', async () => {
    const views = [
      await getOrder(orderA.id, U.CLIENT.cookie),
      await getOrder(orderA.id, U.ADMIN.cookie),
      await getDeliv(orderA.id, U.CLIENT.cookie),
      await getDeliv(orderA.id, U.ADMIN.cookie),
      await getDeliv(orderA.id, U.CLIENT.cookie, '?requireUnlocked=true'),
      await getDeliv(orderA.id, U.ADMIN.cookie, '?requireUnlocked=true'),
      await call('GET /api/orders', '/api/orders', { cookie: U.CLIENT.cookie }),
      await call('GET /api/orders/{id}/updates', `/api/orders/${orderA.id}/updates`, { cookie: U.CLIENT.cookie }),
    ];
    for (const v of views) {
      assert.ok(!v.text.includes(SECRET_KEY), `leaked key: ${v.text.slice(0, 120)}`);
      assert.ok(!v.text.includes(SECRET_SHA), `leaked sha: ${v.text.slice(0, 120)}`);
    }
    assert.deepEqual(views.slice(4, 6).map((v) => v.status), [403, 403]);
    assert.equal(views[2].json.unlocked, false);
    assert.equal(views[2].json.finalAssetKey, null);
    assert.equal(views[2].json.finalFileSha256, null);
    const artistView = await getDeliv(orderA.id, U.ARTIST.cookie);
    assert.equal(artistView.json.finalAssetKey, SECRET_KEY);
    assert.equal((await getDeliv(orderA.id, U.ARTIST.cookie, '?requireUnlocked=true')).status, 403); // literal contract reading
  });

  it('two concurrent final payments → one 200, one 409; completedOrdersCount +1 exactly once', async () => {
    const before = (await call('GET /api/artists/{id}', `/api/artists/${U.ARTIST.id}`)).json.completedOrdersCount;
    const rs = await Promise.all([pay('final', orderA.id, 'pi_fin_1'), pay('final', orderA.id, 'pi_fin_2')]);
    assert.deepEqual(rs.map((r) => r.status).sort(), [200, 409]);
    const ok = rs.find((r) => r.status === 200).json;
    assert.equal(ok.order.status, 'COMPLETED');
    assert.equal(ok.deliverable.finalAssetKey, SECRET_KEY);
    const afterCount = (await call('GET /api/artists/{id}', `/api/artists/${U.ARTIST.id}`)).json.completedOrdersCount;
    assert.equal(afterCount, before + 1);
    assert.equal((await getDeliv(orderA.id, U.CLIENT.cookie, '?requireUnlocked=true')).json.finalAssetKey, SECRET_KEY);
    assert.equal((await post(orderA.id, 'updates', { updateType: 'BONUS_WIP', notes: 'after completion' }, U.ARTIST.cookie)).status, 409);
    assert.equal((await transition(orderA.id, 'CANCEL', U.CLIENT.cookie)).status, 409);
  });

  it('[fixed: GAP-5] legacy SKETCH_REVIEW: APPROVE_SKETCH before any SKETCH update → 409; succeeds once a SKETCH exists', async () => {
    const o = await legacySketchReviewOrder({ withSketch: false });
    assert.equal((await transition(o.id, 'APPROVE_SKETCH', U.CLIENT.cookie)).status, 409);
    assert.equal((await post(o.id, 'updates', { updateType: 'WIP_PROGRESS', notes: 'not a sketch' }, U.ARTIST.cookie)).status, 201);
    assert.equal((await transition(o.id, 'APPROVE_SKETCH', U.CLIENT.cookie)).status, 409, 'WIP_PROGRESS does not count as a sketch');
    assert.equal((await postSketch(o.id)).status, 201);
    const r = await transition(o.id, 'APPROVE_SKETCH', U.CLIENT.cookie);
    assert.equal(r.status, 200);
    assert.equal(r.json.status, 'IN_PROGRESS');
  });

  it('[fixed: GAP-6] CANCEL after the deposit → 409 for client and artist; order untouched', async () => {
    const o = await inProgressOrder();
    assert.equal((await transition(o.id, 'CANCEL', U.ARTIST.cookie)).status, 409);
    assert.equal((await transition(o.id, 'CANCEL', U.CLIENT.cookie)).status, 409);
    const legacy = await legacySketchReviewOrder();
    assert.equal((await transition(legacy.id, 'CANCEL', U.ARTIST.cookie)).status, 409);
    const after = await getOrder(o.id, U.CLIENT.cookie);
    assert.equal(after.json.status, 'IN_PROGRESS');
    assert.equal(after.json.depositPaid, true);
  });

  it('[fixed: GAP-4] opening a dispute on a COMPLETED order → 409; order stays COMPLETED and unlocked', async () => {
    assert.equal((await openDispute(orderA.id)).status, 409);
    assert.equal((await openDispute(orderA.id, U.ARTIST.cookie)).status, 409);
    const o = await getOrder(orderA.id, U.CLIENT.cookie);
    assert.equal(o.json.status, 'COMPLETED');
    assert.equal(o.json.hasActiveDispute, false);
    assert.equal(o.json.deliverable.unlocked, true);
  });
});

// ===========================================================================
describe('5. BOLA / IDOR, roles, 401 vs 403 vs 404 vs 422', () => {
  const ops = (id) => [
    ['GET /api/orders/{id}', 'GET', `/api/orders/${id}`],
    ['GET /api/orders/{id}/updates', 'GET', `/api/orders/${id}/updates`],
    ['GET /api/orders/{id}/deliverable', 'GET', `/api/orders/${id}/deliverable`],
    ['GET /api/orders/{id}/dispute', 'GET', `/api/orders/${id}/dispute`],
    ['PATCH /api/orders/{id}', 'PATCH', `/api/orders/${id}`, { action: 'CANCEL' }],
    ['POST /api/orders/{id}/pay-deposit', 'POST', `/api/orders/${id}/pay-deposit`, { paymentReference: 'pi_x' }],
    ['POST /api/orders/{id}/updates', 'POST', `/api/orders/${id}/updates`, { updateType: 'WIP_PROGRESS', notes: 'x' }],
    ['POST /api/orders/{id}/deliverable', 'POST', `/api/orders/${id}/deliverable`, deliverable('evil/key.png')],
    ['POST /api/orders/{id}/pay-final', 'POST', `/api/orders/${id}/pay-final`, { paymentReference: 'pi_x' }],
    ['POST /api/orders/{id}/dispute', 'POST', `/api/orders/${id}/dispute`, { reasonCode: 'OTHER', details: 'freeze attempt here' }],
  ];

  const resolveOp = (id) => ['PATCH /api/orders/{id}/dispute', 'PATCH', `/api/orders/${id}/dispute`, { resolutionStatus: 'DISMISSED', resolutionNotes: 'Probe resolution note.' }];

  it('unauthenticated → 401 everywhere (auth is checked before id validation)', async () => {
    for (const [op, , p, body] of [...ops(orderA.id), ...ops('not-a-uuid'), resolveOp(orderA.id), resolveOp('not-a-uuid')]) {
      assert.equal((await call(op, p, { body })).status, 401, p);
    }
  });

  it('non-participant (BOTH role) and second artist → 403 on all 11 order operations, no leak', async () => {
    for (const who of ['OUTSIDER', 'ARTIST2']) {
      for (const [op, , p, body] of [...ops(orderA.id), resolveOp(orderA.id)]) {
        const r = await call(op, p, { cookie: U[who].cookie, body });
        assert.equal(r.status, 403, `${who} ${op}`);
        assert.ok(!r.text.includes(SECRET_KEY));
      }
    }
    const list = await call('GET /api/orders', '/api/orders?role=all', { cookie: U.OUTSIDER.cookie });
    assert.ok(!list.json.items.some((o) => o.id === orderA.id));
  });

  it('ADMIN: 200 on the 4 GETs, 403 on all 6 writes; not in /api/orders list', async () => {
    for (const [op, m, p, body] of ops(orderA.id)) {
      const r = await call(op, p, { cookie: U.ADMIN.cookie, body });
      assert.equal(r.status, m === 'GET' ? 200 : 403, op);
    }
    const list = await call('GET /api/orders', '/api/orders?role=all', { cookie: U.ADMIN.cookie });
    assert.equal(list.json.pagination.totalItems, 0);
  });

  it('authenticated: malformed id → 422, unknown id → 404', async () => {
    for (const [op, , p, body] of ops('not-a-uuid')) assert.equal((await call(op, p, { cookie: U.CLIENT.cookie, body })).status, 422, op);
    for (const [op, , p, body] of ops('99999999-9999-4999-8999-999999999999')) assert.equal((await call(op, p, { cookie: U.CLIENT.cookie, body })).status, 404, op);
  });

  it('spoofed actor fields (top-level and camel/snake) → 422', async () => {
    for (const f of ['clientId', 'client_id', 'artistId', 'artist_id', 'authorId', 'openedByUserId', 'userId', 'ownerId']) {
      const r = await call('POST /api/orders', '/api/orders', { cookie: U.CLIENT.cookie, body: { tierId: tierMain.id, briefSummary: 'spoof attempt here', [f]: U.ARTIST.id } });
      assert.equal(r.status, 422, f);
    }
    const nested = await call('PATCH /api/artists/{id}', `/api/artists/${U.ARTIST.id}`, { cookie: U.ARTIST.cookie, body: { showcase: { postgresUserId: U.ARTIST2.id } } });
    assert.equal(nested.status, 422);
  });

  it('profile / tier ownership and role gates', async () => {
    assert.equal((await call('PATCH /api/artists/{id}', `/api/artists/${U.ARTIST.id}`, { cookie: U.ARTIST2.cookie, body: { bio: 'defaced' } })).status, 403);
    assert.equal((await call('PATCH /api/tiers/{id}', `/api/tiers/${tierMain.id}`, { cookie: U.ARTIST2.cookie, body: { basePriceCents: 100 } })).status, 403);
    assert.equal((await call('PATCH /api/tiers/{id}', `/api/tiers/${tierMain.id}`, { cookie: U.ADMIN.cookie, body: { isActive: false } })).status, 403);
    assert.equal((await call('POST /api/tiers', '/api/tiers', { cookie: U.CLIENT.cookie, body: { title: 'xx', description: 'x', mediumSummary: 'xx', basePriceCents: 100, estimatedTurnaroundDays: 1, updateIntervalDays: 1 } })).status, 403);
    assert.equal((await call('POST /api/orders', '/api/orders', { cookie: U.ARTIST2.cookie, body: { tierId: tierMain.id, briefSummary: 'artist-only account order' } })).status, 403);
    assert.equal((await call('GET /api/artists/{id}/tiers', `/api/artists/${U.ARTIST.id}/tiers?includeInactive=true`)).status, 401);
    assert.equal((await call('GET /api/artists/{id}/tiers', `/api/artists/${U.ARTIST.id}/tiers?includeInactive=true`, { cookie: U.ARTIST2.cookie })).status, 403);
  });

  it('tier edits never change existing orders (snapshot)', async () => {
    const o = await newOrder(tierMain);
    const r = await call('PATCH /api/tiers/{id}', `/api/tiers/${tierMain.id}`, { cookie: U.ARTIST.cookie, body: { basePriceCents: 50000 } });
    assert.equal(r.status, 200);
    assert.equal((await getOrder(o.id, U.CLIENT.cookie)).json.agreedPriceCents, 10001);
    await call('PATCH /api/tiers/{id}', `/api/tiers/${tierMain.id}`, { cookie: U.ARTIST.cookie, body: { basePriceCents: 10001 } });
  });
});

// ===========================================================================
describe('6. Injection, input hardening & sessions', () => {
  it('Mongo operators, bracket smuggling, prototype keys, duplicate query params → 422', async () => {
    const cases = [
      ['GET /api/artists', '/api/artists?medium[$ne]=x'],
      ['GET /api/artists', '/api/artists?$where=1'],
      ['GET /api/artists', '/api/artists?tag=a&tag=b'],
      ['GET /api/tiers', '/api/tiers?q=a&q=b'],
      ['GET /api/tiers', '/api/tiers?limit=101'],
      ['GET /api/tiers', '/api/tiers?page=0'],
      ['GET /api/tiers', '/api/tiers?minPriceCents=abc'],
    ];
    for (const [op, p] of cases) assert.equal((await call(op, p)).status, 422, p);
    const bodies = [
      { showcase: { mediums: { $gt: '' } } },
      { showcase: { 'styleNotes.summary': 'x' } },
    ];
    for (const body of bodies) {
      assert.equal((await call('PATCH /api/artists/{id}', `/api/artists/${U.ARTIST.id}`, { cookie: U.ARTIST.cookie, body })).status, 422);
    }
    for (const rawBody of ['{"__proto__":{"role":"ADMIN"},"bio":"x"}', '{"constructor":{"prototype":{"x":1}},"bio":"x"}']) {
      assert.equal((await call('PATCH /api/artists/{id}', `/api/artists/${U.ARTIST.id}`, { cookie: U.ARTIST.cookie, rawBody })).status, 422);
    }
  });

  it('SQL metacharacters are data, not SQL (200, results unaffected)', async () => {
    const r = await call('GET /api/tiers', `/api/tiers?q=${encodeURIComponent("ink' OR '1'='1'; DROP TABLE users; --")}`);
    assert.equal(r.status, 200);
    assert.equal((await call('GET /api/auth/me', '/api/auth/me', { cookie: U.CLIENT.cookie })).status, 200);
  });

  it('URL fields reject javascript:/data: schemes', async () => {
    const o = await newOrder(tierMain);
    await pay('deposit', o.id, 'pi_inj');
    for (const url of ['javascript:alert(1)', 'data:text/html,<script>1</script>', '//evil.example/x']) {
      assert.equal((await post(o.id, 'updates', { updateType: 'SKETCH', notes: 'x', previewAssetUrl: url }, U.ARTIST.cookie)).status, 422, url);
    }
  });

  it('portfolio images: http(s) and real PNG/JPEG/WebP/GIF data URLs are stored; scripts, SVG and fakes → 422', async () => {
    const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const bigJpeg = `data:image/jpeg;base64,/9j/4AAQ${'A'.repeat(280_000)}`; // ~210 KB, real JPEG signature
    const patch = (portfolioSamples) => call('PATCH /api/artists/{id}', `/api/artists/${U.ARTIST2.id}`, {
      cookie: U.ARTIST2.cookie, body: { showcase: { mediums: ['ink'], portfolioSamples } },
    });

    const samples = [
      { title: 'Tiny', medium: 'Digital', imageUrl: PNG_1PX },
      ...Array.from({ length: 5 }, (_, i) => ({ title: `Big ${i + 1}`, medium: 'Digital', imageUrl: bigJpeg })),
      { title: 'Hosted', medium: 'Ink', imageUrl: 'https://cdn.example.com/hosted.png' },
    ];
    const ok = await patch(samples); // ~1.4 MB body: above 100 KB, within the 4 MB artist limit
    assert.equal(ok.status, 200, ok.text.slice(0, 300));
    const stored = (await call('GET /api/artists/{id}', `/api/artists/${U.ARTIST2.id}`)).json.showcase.portfolioSamples;
    assert.deepEqual(stored.map((x) => x.imageUrl), samples.map((x) => x.imageUrl));

    const rejected = [
      'javascript:alert(1)',
      'data:text/html,<script>1</script>',
      'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9ImFsZXJ0KDEpIi8+',
      `data:image/png;base64,${Buffer.from('<script>alert(1)</script>').toString('base64')}`,
      '//evil.example/x.png',
      `data:image/jpeg;base64,/9j/4AAQ${'A'.repeat(300_000)}`,
    ];
    for (const imageUrl of rejected) {
      const r = await patch([{ title: 'Bad', medium: 'Ink', imageUrl }]);
      assert.equal(r.status, 422, imageUrl.slice(0, 40));
    }
    assert.equal((await patch([])).status, 200); // leave ARTIST2's portfolio empty again
  });

  it('[fixed: GAP-7] asset key allowlist rejects traversal, encoding, absolute and malformed keys (422)', async () => {
    const o = await inProgressOrder();
    const rejected = [
      '../../etc/passwd', '..\\..\\win.ini', 'a/../b', '%2e%2e/%2e%2e/secrets/key.pem', 'a%2fb.png',
      '/etc/passwd', 'a\\b.png', 'a//b.png', 'a/b/', 'a b.png', '.hidden', 'file\u0000.png', 'C:/x.png',
    ];
    for (const key of rejected) {
      assert.equal((await post(o.id, 'deliverable', deliverable(key), U.ARTIST.cookie)).status, 422, key);
    }
    assert.equal((await getOrder(o.id, U.CLIENT.cookie)).json.status, 'IN_PROGRESS', 'nothing was stored');
    assert.equal((await post(o.id, 'deliverable', deliverable(`deliverables/audit-${RUN}/v1.final-master_4k.png`), U.ARTIST.cookie)).status, 201);
  });

  it('[fixed: GAP-9] malformed JSON → 422; oversized body → declared 413', async () => {
    assert.equal((await call('PATCH /api/artists/{id}', `/api/artists/${U.ARTIST.id}`, { cookie: U.ARTIST.cookie, rawBody: '{"bio":' })).status, 422);
    // General limit (100 KB) on every route except signed-in artist profile writes.
    const big = await call('POST /api/orders', '/api/orders', { cookie: U.CLIENT.cookie, body: { tierId: tierMain.id, briefSummary: 'x'.repeat(200_000) } });
    assert.equal(big.status, 413);
    assert.equal(big.json.error.code, 'PAYLOAD_TOO_LARGE');
    // Artist profile writes carry portfolios with uploaded images: 4 MB, still capped.
    const huge = await call('PATCH /api/artists/{id}', `/api/artists/${U.ARTIST.id}`, { cookie: U.ARTIST.cookie, body: { bio: 'x'.repeat(4_300_000) } });
    assert.equal(huge.status, 413);
    assert.equal(huge.json.error.code, 'PAYLOAD_TOO_LARGE');
    // ...and only for signed-in callers: anonymous bodies keep the 100 KB limit there too.
    const anon = await call('PATCH /api/artists/{id}', `/api/artists/${U.ARTIST.id}`, { body: { bio: 'x'.repeat(200_000) } });
    assert.equal(anon.status, 413);
    // Order updates carry pictures: 2 MB for signed-in callers, 100 KB otherwise.
    const pic = `data:image/jpeg;base64,/9j/4AAQ${'A'.repeat(290_000)}`;
    const tooMany = await call('POST /api/orders/{id}/updates', `/api/orders/${orderA.id}/updates`, {
      cookie: U.CLIENT.cookie, body: { updateType: 'REVISION_NOTE', notes: 'x', referenceImages: Array(8).fill(pic) },
    });
    assert.equal(tooMany.status, 413);
    const anonUpdate = await call('POST /api/orders/{id}/updates', `/api/orders/${orderA.id}/updates`, {
      body: { updateType: 'REVISION_NOTE', notes: 'x', referenceImages: [pic] },
    });
    assert.equal(anonUpdate.status, 413);
  });

  it('tampered / foreign-secret cookies → 401; deactivated user → 401 immediately', async () => {
    const [name, token] = U.OUTSIDER.cookie.split('=');
    const tampered = `${name}=${token.slice(0, -2)}${token.endsWith('AA') ? 'BB' : 'AA'}`;
    assert.equal((await call('GET /api/auth/me', '/api/auth/me', { cookie: tampered })).status, 401);
    await db.query('UPDATE users SET is_active = FALSE WHERE id = $1', [U.OUTSIDER.id]);
    assert.equal((await call('GET /api/auth/me', '/api/auth/me', { cookie: U.OUTSIDER.cookie })).status, 401);
    await db.query('UPDATE users SET is_active = TRUE WHERE id = $1', [U.OUTSIDER.id]);
  });

  it('role changes apply on the next request (demoted ADMIN loses read access)', async () => {
    await db.query('UPDATE users SET role = $1 WHERE id = $2', ['CLIENT', U.ADMIN.id]);
    assert.equal((await getOrder(orderA.id, U.ADMIN.cookie)).status, 403);
    await db.query('UPDATE users SET role = $1 WHERE id = $2', ['ADMIN', U.ADMIN.id]);
  });

  it('[current behavior: GAP-1] a session cookie copied before logout still works after logout', async () => {
    const login = await call('POST /api/auth/login', '/api/auth/login', { body: { email: `${U.ARTIST2.username}@example.com`, password: PASSWORD } });
    const stolen = sessionCookie(login);
    const out = await call('POST /api/auth/logout', '/api/auth/logout', { cookie: stolen });
    assert.equal(out.status, 204);
    assert.match(out.headers.getSetCookie().join(';'), /crabink_session=;/);
    assert.equal((await call('GET /api/auth/me', '/api/auth/me', { cookie: stolen })).status, 200);
  });
});

// ===========================================================================
describe('7. [fixed: GAP-3] Admin dispute resolution (PATCH /api/orders/{id}/dispute)', () => {
  const NOTES = 'Reviewed evidence from both parties.';

  it('only ADMIN may resolve: 401 / 403 for participants and others; 422 / 404 / 409 for bad targets', async () => {
    const o = await disputedOrder('sketch');
    const body = { resolutionStatus: 'DISMISSED', resolutionNotes: NOTES };
    assert.equal((await resolve(o.id, body, null)).status, 401);
    for (const who of ['CLIENT', 'ARTIST', 'OUTSIDER', 'ARTIST2']) {
      assert.equal((await resolve(o.id, body, U[who].cookie)).status, 403, who);
    }
    assert.equal((await resolve('not-a-uuid', body)).status, 422);
    assert.equal((await resolve('99999999-9999-4999-8999-999999999999', body)).status, 404);
    assert.equal((await resolve(orderA.id, body)).status, 409, 'COMPLETED order has no active dispute');
    assert.equal((await getOrder(o.id, U.CLIENT.cookie)).json.status, 'DISPUTED', 'rejected attempts changed nothing');
  });

  it('validates the body: enum, required notes for terminal outcomes, no extra keys', async () => {
    const o = await disputedOrder('sketch');
    for (const body of [
      {},
      { resolutionStatus: 'OPEN', resolutionNotes: NOTES },
      { resolutionStatus: 'RESOLVED_ARTIST', resolutionNotes: NOTES },
      { resolutionStatus: 'RESOLVED_REFUND' },
      { resolutionStatus: 'RESOLVED_REFUND', resolutionNotes: 'short' },
      { resolutionStatus: 'DISMISSED', resolutionNotes: NOTES, resolvedByAdminId: U.ADMIN.id },
      { resolutionStatus: 'DISMISSED', resolutionNotes: NOTES, status: 'COMPLETED' },
    ]) {
      assert.equal((await resolve(o.id, body)).status, 422, JSON.stringify(body));
    }
    assert.equal((await getOrder(o.id, U.CLIENT.cookie)).json.status, 'DISPUTED');
  });

  it('OPEN → UNDER_REVIEW keeps the order frozen; RELEASE_TO_ARTIST resumes it to AWAITING_FINAL_PAYMENT', async () => {
    const o = await disputedOrder('delivered');
    const review = await resolve(o.id, { resolutionStatus: 'UNDER_REVIEW' });
    assert.equal(review.status, 200);
    assert.equal(review.json.dispute.resolutionStatus, 'UNDER_REVIEW');
    assert.equal(review.json.dispute.resolvedAt, null);
    assert.equal(review.json.order.status, 'DISPUTED');
    assert.equal((await resolve(o.id, { resolutionStatus: 'UNDER_REVIEW' })).status, 409, 'already under review');
    assert.equal((await pay('final', o.id, 'pi_frozen')).status, 409, 'still frozen while under review');
    assert.equal((await openDispute(o.id, U.ARTIST.cookie)).status, 409, 'one active dispute at a time');

    const r = await resolve(o.id, { resolutionStatus: 'RESOLVED_RELEASE_TO_ARTIST', resolutionNotes: NOTES });
    assert.equal(r.status, 200);
    assert.equal(r.json.dispute.resolutionStatus, 'RESOLVED_RELEASE_TO_ARTIST');
    assert.equal(r.json.dispute.resolvedByAdminId, U.ADMIN.id);
    assert.ok(r.json.dispute.resolvedAt);
    assert.equal(r.json.dispute.resolutionNotes, NOTES);
    assert.equal(r.json.order.status, 'AWAITING_FINAL_PAYMENT');
    assert.equal(r.json.order.nextUpdateDueAt, null);
    assert.equal((await resolve(o.id, { resolutionStatus: 'DISMISSED', resolutionNotes: NOTES })).status, 409, 'already resolved');

    assert.ok(!(await getDeliv(o.id, U.CLIENT.cookie)).text.includes(`${o.id}.png`), 'still locked until paid');
    const paid = await pay('final', o.id, 'pi_after_resolution');
    assert.equal(paid.status, 200);
    assert.equal(paid.json.order.status, 'COMPLETED');
    const list = await call('GET /api/orders/{id}/dispute', `/api/orders/${o.id}/dispute`, { cookie: U.CLIENT.cookie });
    assert.equal(list.json.items[0].resolutionStatus, 'RESOLVED_RELEASE_TO_ARTIST');
  });

  it('DISMISSED on a sketch-stage dispute resumes SKETCH_REVIEW with a fresh update deadline; it can be disputed again', async () => {
    const o = await disputedOrder('sketch');
    const r = await resolve(o.id, { resolutionStatus: 'DISMISSED', resolutionNotes: NOTES });
    assert.equal(r.status, 200);
    assert.equal(r.json.order.status, 'SKETCH_REVIEW');
    assert.ok(r.json.order.nextUpdateDueAt, 'update window restarted');
    assert.ok(new Date(r.json.order.nextUpdateDueAt) <= new Date(r.json.order.targetCompletionAt), 'capped at target completion');
    assert.equal((await openDispute(o.id)).status, 201, 'a new dispute may be opened after resolution');
  });

  it('RESOLVED_REFUND / RESOLVED_PARTIAL_REFUND close the order as CANCELLED and keep the asset locked', async () => {
    for (const outcome of ['RESOLVED_REFUND', 'RESOLVED_PARTIAL_REFUND']) {
      const o = await disputedOrder('delivered');
      const r = await resolve(o.id, { resolutionStatus: outcome, resolutionNotes: NOTES });
      assert.equal(r.status, 200, outcome);
      assert.equal(r.json.order.status, 'CANCELLED');
      assert.equal(r.json.order.finalPaid, false);
      const d = await getDeliv(o.id, U.CLIENT.cookie);
      assert.equal(d.json.unlocked, false);
      assert.equal(d.json.finalAssetKey, null);
      assert.equal((await getDeliv(o.id, U.CLIENT.cookie, '?requireUnlocked=true')).status, 403);
      assert.equal((await pay('final', o.id, 'pi_after_refund')).status, 409);
      assert.equal((await openDispute(o.id)).status, 409, 'cancelled orders cannot be disputed');
    }
  });

  it('two concurrent resolutions → exactly one 200, one 409', async () => {
    const o = await disputedOrder('delivered');
    const rs = await Promise.all([
      resolve(o.id, { resolutionStatus: 'RESOLVED_REFUND', resolutionNotes: NOTES }),
      resolve(o.id, { resolutionStatus: 'RESOLVED_RELEASE_TO_ARTIST', resolutionNotes: NOTES }),
    ]);
    assert.deepEqual(rs.map((r) => r.status).sort(), [200, 409]);
    const { rows } = await db.query('SELECT COUNT(*)::int AS n FROM disputes WHERE order_id = $1 AND resolved_at IS NOT NULL', [o.id]);
    assert.equal(rows[0].n, 1);
  });

  it('an ADMIN who is a participant in the order cannot resolve its dispute (403)', async () => {
    const o = await disputedOrder('sketch');
    await db.query('UPDATE users SET role = $1 WHERE id = $2', ['ADMIN', U.CLIENT.id]);
    try {
      assert.equal((await resolve(o.id, { resolutionStatus: 'RESOLVED_REFUND', resolutionNotes: NOTES }, U.CLIENT.cookie)).status, 403);
    } finally {
      await db.query('UPDATE users SET role = $1 WHERE id = $2', ['CLIENT', U.CLIENT.id]);
    }
    assert.equal((await getOrder(o.id, U.CLIENT.cookie)).json.status, 'DISPUTED');
  });
});

// ===========================================================================
describe('8. Roles: CLIENT sign-up, artist onboarding (BOTH / ARTIST), seller-only switching', () => {
  const profilePatch = (key, body, cookie = U[key].cookie) => call('PATCH /api/artists/{id}', `/api/artists/${U[key].id}`, { cookie, body });
  const order = (cookie) => call('POST /api/orders', '/api/orders', { cookie, body: { tierId: tierMain.id, briefSummary: `Role audit order ${RUN} ${Math.random()}` } });
  const NOTES = 'Reviewed evidence from both parties.';

  it('public sign-up only creates CLIENT accounts: ARTIST, BOTH and ADMIN → 422', async () => {
    for (const role of ['ARTIST', 'BOTH', 'ADMIN']) {
      const name = `audit_badrole_${role.toLowerCase()}_${RUN}`;
      const r = await call('POST /api/auth/register', '/api/auth/register', {
        body: { email: `${name}@example.com`, username: name, displayName: 'Bad role', password: PASSWORD, role },
      });
      assert.equal(r.status, 422, role);
      assert.equal(r.json.error.code, 'VALIDATION_ERROR');
    }
    const { rows } = await db.query("SELECT count(*)::int AS n FROM users WHERE username LIKE $1", [`audit_badrole_%_${RUN}`]);
    assert.equal(rows[0].n, 0);
    await register('BUYER', 'CLIENT'); // an explicit CLIENT is still accepted
    assert.equal(await roleOf('BUYER'), 'CLIENT');
  });

  it('onboarding: CLIENT → BOTH by default, ARTIST when sellerOnly; ADMIN 403; repeat 409; bad flag 422', async () => {
    await register('NEWBIE');
    const bad = await call('POST /api/artists', '/api/artists', { cookie: U.NEWBIE.cookie, body: { bio: 'x', sellerOnly: 'yes' } });
    assert.equal(bad.status, 422);
    assert.equal(await roleOf('NEWBIE'), 'CLIENT'); // nothing changed on a rejected request
    await onboard('NEWBIE');
    assert.equal(await roleOf('NEWBIE'), 'BOTH');
    assert.equal((await call('POST /api/artists', '/api/artists', { cookie: U.NEWBIE.cookie, body: { bio: 'again' } })).status, 409);

    await register('SELLER');
    await onboard('SELLER', true);
    assert.equal(await roleOf('SELLER'), 'ARTIST');

    assert.equal((await call('POST /api/artists', '/api/artists', { cookie: U.ADMIN.cookie, body: { bio: 'admin shop' } })).status, 403);
    assert.equal(await roleOf('ADMIN'), 'ADMIN');

    // BOTH can sell (tier) and buy (order); seller-only ARTIST cannot buy.
    const tier = await call('POST /api/tiers', '/api/tiers', {
      cookie: U.NEWBIE.cookie,
      body: { title: 'Newbie tier', description: 'Audit tier', mediumSummary: 'Ink', basePriceCents: 500, estimatedTurnaroundDays: 5, updateIntervalDays: 2, maxRevisions: 1 },
    });
    assert.equal(tier.status, 201, tier.text);
    assert.equal((await order(U.NEWBIE.cookie)).status, 201);
    assert.equal((await order(U.SELLER.cookie)).status, 403);
  });

  const blockedBecause = (res) => {
    assert.equal(res.status, 409, res.text);
    assert.equal(res.json.error.code, 'CONFLICT');
    assert.ok(res.json.error.details.every((d) => d.field === 'sellerOnly'));
    return res.json.error.details.map((d) => d.issue.split(':')[0]);
  };

  it('seller-only is blocked while purchases are open: unpaid deposit, unpaid in-progress work, active dispute (409); bought orders never vanish', async () => {
    // NEWBIE is BOTH and placed an order in the previous test (deposit not paid).
    const pending = (await db.query("SELECT id FROM commission_orders WHERE client_id = $1 AND status = 'PENDING_DEPOSIT'", [U.NEWBIE.id])).rows;
    assert.ok(pending.length >= 1);
    assert.deepEqual(blockedBecause(await profilePatch('NEWBIE', { sellerOnly: true })), ['UNPAID_DEPOSIT']);
    assert.equal(await roleOf('NEWBIE'), 'BOTH', 'nothing changed');
    for (const { id } of pending) assert.equal((await transition(id, 'CANCEL', U.NEWBIE.cookie)).status, 200);

    // Deposit paid, not finished → wait and pay in full.
    const bought = await inProgressOrder(tierMain, U.NEWBIE.cookie);
    assert.deepEqual(blockedBecause(await profilePatch('NEWBIE', { sellerOnly: true, bio: 'should not save' })), ['AWAITING_FULL_PAYMENT']);
    assert.notEqual((await call('GET /api/artists/{id}', `/api/artists/${U.NEWBIE.id}`)).json.bio, 'should not save', 'the whole PATCH is refused');

    // Active dispute → wait for the Crab Court.
    assert.equal((await openDispute(bought.id, U.NEWBIE.cookie)).status, 201);
    assert.deepEqual(blockedBecause(await profilePatch('NEWBIE', { sellerOnly: true })), ['ACTIVE_DISPUTE']);
    assert.equal((await resolve(bought.id, { resolutionStatus: 'UNDER_REVIEW' })).status, 200);
    assert.deepEqual(blockedBecause(await profilePatch('NEWBIE', { sellerOnly: true })), ['ACTIVE_DISPUTE']);
    assert.equal((await resolve(bought.id, { resolutionStatus: 'RESOLVED_REFUND', resolutionNotes: NOTES })).status, 200);

    // All wrapped up: the switch goes through and every bought order is still listed.
    const toArtist = await profilePatch('NEWBIE', { sellerOnly: true });
    assert.equal(toArtist.status, 200, toArtist.text);
    assert.equal(await roleOf('NEWBIE'), 'ARTIST');
    const listed = (await call('GET /api/orders', '/api/orders?role=client&limit=100', { cookie: U.NEWBIE.cookie })).json.items.map((o) => o.id);
    for (const id of [...pending.map((p) => p.id), bought.id]) assert.ok(listed.includes(id), `bought order ${id} still listed`);
    assert.equal((await getOrder(bought.id, U.NEWBIE.cookie)).status, 200);
    assert.equal((await order(U.NEWBIE.cookie)).status, 403, 'seller-only cannot buy');
  });

  it('onboarding straight to seller-only is blocked the same way; a plain onboarding still works', async () => {
    const placed = await order(U.BUYER.cookie); // BUYER is a CLIENT with an unpaid order
    assert.equal(placed.status, 201, placed.text);
    const r = await call('POST /api/artists', '/api/artists', { cookie: U.BUYER.cookie, body: { bio: 'x', sellerOnly: true } });
    assert.deepEqual(blockedBecause(r), ['UNPAID_DEPOSIT']);
    assert.equal(await roleOf('BUYER'), 'CLIENT');
    assert.equal((await call('GET /api/artists/{id}', `/api/artists/${U.BUYER.id}`)).status, 404, 'no profile was created');
    await onboard('BUYER'); // BOTH is fine: they can still finish what they bought
    assert.equal(await roleOf('BUYER'), 'BOTH');
  });

  it('switching seller-only mode: ARTIST ⇄ BOTH, new orders blocked only while seller-only', async () => {
    // NEWBIE is ARTIST from the previous test, with no open purchases.
    assert.equal((await profilePatch('NEWBIE', { sellerOnly: false })).status, 200);
    assert.equal(await roleOf('NEWBIE'), 'BOTH');
    const again = await order(U.NEWBIE.cookie);
    assert.equal(again.status, 201);
    assert.deepEqual(blockedBecause(await profilePatch('NEWBIE', { sellerOnly: true })), ['UNPAID_DEPOSIT']);

    // Only the owner can switch, only with a profile, only with a boolean.
    assert.equal((await profilePatch('NEWBIE', { sellerOnly: true }, U.ARTIST.cookie)).status, 403);
    assert.equal((await profilePatch('CLIENT', { sellerOnly: true })).status, 404);
    assert.equal((await profilePatch('NEWBIE', { sellerOnly: 'true' })).status, 422);
    assert.equal(await roleOf('NEWBIE'), 'BOTH');
    assert.equal(await roleOf('CLIENT'), 'CLIENT');
  });
});

// ===========================================================================
describe('9. Saved payment methods: metadata only, Luhn guard, strict ownership', () => {
  const NEXT_YEAR = new Date().getUTCFullYear() + 1;
  const card = (over = {}) => ({ cardType: 'CREDIT', brand: 'VISA', last4: '4242', expMonth: 12, expYear: NEXT_YEAR + 3, cardholderName: 'Audit Client', ...over });
  const list = (cookie) => call('GET /api/payment-methods', '/api/payment-methods', { cookie });
  const save = (body, cookie = U.CLIENT.cookie) => call('POST /api/payment-methods', '/api/payment-methods', { cookie, body });
  const remove = (id, cookie = U.CLIENT.cookie) => call('DELETE /api/payment-methods/{id}', `/api/payment-methods/${id}`, { cookie });
  const countFor = async (userId) => (await db.query('SELECT count(*)::int AS n FROM saved_payment_methods WHERE user_id = $1', [userId])).rows[0].n;

  it('save → list → delete your own card; only metadata is stored and returned; duplicates 409', async () => {
    const saved = await save(card());
    assert.equal(saved.status, 201, saved.text);
    assert.match(saved.json.paymentRef, /^pm_[a-f0-9]{32}$/);
    assert.deepEqual(
      { cardType: saved.json.cardType, brand: saved.json.brand, last4: saved.json.last4, expMonth: saved.json.expMonth },
      { cardType: 'CREDIT', brand: 'VISA', last4: '4242', expMonth: 12 },
    );
    const { rows } = await db.query('SELECT * FROM saved_payment_methods WHERE id = $1', [saved.json.id]);
    assert.equal(rows[0].user_id, U.CLIENT.id); // owner comes from the session
    assert.deepEqual(Object.keys(rows[0]).sort(), ['brand', 'card_type', 'cardholder_name', 'created_at', 'exp_month', 'exp_year', 'id', 'last4', 'payment_ref', 'user_id']);

    assert.ok((await list(U.CLIENT.cookie)).json.data.some((m) => m.id === saved.json.id));
    assert.equal((await save(card())).status, 409); // same card again
    assert.equal((await save(card({ cardType: 'DEBIT' }))).status, 201); // a different card is fine

    assert.equal((await remove(saved.json.id)).status, 204);
    assert.equal((await remove(saved.json.id)).status, 404);
    assert.ok(!(await list(U.CLIENT.cookie)).json.data.some((m) => m.id === saved.json.id));
  });

  it('raw card numbers (Luhn-valid or not), CVV, PANs hidden in other fields and expired cards → 422; nothing stored', async () => {
    const before = await countFor(U.CLIENT.id);
    const rejected = [
      { ...card(), cardNumber: '4242424242424242' },
      { ...card(), cardNumber: '4242424242424241' }, // fails Luhn: still a raw card field
      { ...card(), cvv: '123' },
      { ...card(), cvc: '1234' },
      { ...card(), card: { number: '5555555555554444', cvv: '123' } },
      card({ cardholderName: 'Audit 4000 0566 5566 5556' }),
      card({ last4: '4242424242424242' }),
      card({ expYear: 2020 }),
      card({ expYear: new Date().getUTCFullYear(), expMonth: new Date().getUTCMonth() }), // last month (or 0 in January)
      card({ brand: 'DINERS' }),
    ];
    for (const body of rejected) {
      const r = await save(body);
      assert.equal(r.status, 422, JSON.stringify(body));
      assert.ok(!/4242424242424242|5555555555554444/.test(r.text), 'card numbers are never echoed');
    }
    assert.equal(await countFor(U.CLIENT.id), before);
  });

  it('BOLA: other users cannot list or delete your cards (404, row intact); 401 anonymous; 403 ADMIN; 422 malformed id', async () => {
    const theirs = await save(card({ last4: '1881', brand: 'MASTERCARD', cardholderName: 'Audit Outsider' }), U.OUTSIDER.cookie);
    assert.equal(theirs.status, 201, theirs.text);

    assert.ok(!(await list(U.CLIENT.cookie)).json.data.some((m) => m.id === theirs.json.id));
    assert.equal((await remove(theirs.json.id, U.CLIENT.cookie)).status, 404);
    assert.equal((await remove(theirs.json.id, U.ARTIST.cookie)).status, 404);
    assert.equal(await countFor(U.OUTSIDER.id), 1);

    for (const r of [await list(null), await save(card(), null), await remove(theirs.json.id, null)]) assert.equal(r.status, 401);
    for (const r of [await list(U.ADMIN.cookie), await save(card(), U.ADMIN.cookie), await remove(theirs.json.id, U.ADMIN.cookie)]) assert.equal(r.status, 403);
    assert.equal((await remove('not-a-uuid')).status, 422);
    assert.equal((await save({ ...card({ last4: '0005' }), userId: U.OUTSIDER.id })).status, 422); // owner cannot be chosen
  });

  it('CORS: the allowlisted frontend may send DELETE; a foreign origin cannot delete a card (403, row intact)', async () => {
    const pre = await raw('OPTIONS', '/api/payment-methods/x', {
      headers: { Origin: ALLOWED_ORIGIN, 'Access-Control-Request-Method': 'DELETE' },
    });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get('access-control-allow-origin'), ALLOWED_ORIGIN);
    assert.match(pre.headers.get('access-control-allow-methods'), /DELETE/);

    const victim = await save(card({ last4: '0009', cardholderName: 'Audit Client' }));
    assert.equal(victim.status, 201, victim.text);
    const csrf = await call('DELETE /api/payment-methods/{id}', `/api/payment-methods/${victim.json.id}`, {
      cookie: U.CLIENT.cookie,
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(csrf.status, 403);
    assert.equal(csrf.headers.get('access-control-allow-origin'), null);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM saved_payment_methods WHERE id = $1', [victim.json.id])).rows[0].n, 1);
    assert.equal((await remove(victim.json.id)).status, 204);
  });

  it('at most 10 per user, even when 12 saves race (10 × 201, 2 × 409)', async () => {
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) =>
      save(card({ last4: String(1000 + i), cardholderName: 'Audit Seller' }), U.ARTIST.cookie)));
    const codes = results.map((r) => r.status).sort();
    assert.deepEqual(codes, [...Array(10).fill(201), 409, 409]);
    assert.equal(await countFor(U.ARTIST.id), 10);
    assert.equal((await list(U.ARTIST.cookie)).json.data.length, 10);
  });

  it('checkout: own saved card pays (deposit + final); another user\'s → 404, expired → 422, PAN in reference → 422', async () => {
    const mine = await save(card({ last4: '0004', brand: 'DISCOVER' }));
    assert.equal(mine.status, 201, mine.text);
    const theirs = (await list(U.OUTSIDER.cookie)).json.data[0];
    const { rows: [expired] } = await db.query(
      `INSERT INTO saved_payment_methods (user_id, card_type, brand, last4, exp_month, exp_year, cardholder_name, payment_ref)
       VALUES ($1, 'DEBIT', 'MASTERCARD', '4444', 1, 2020, 'Audit Client', $2) RETURNING id`,
      [U.CLIENT.id, `pm_expired_${RUN}`],
    );

    const o = await newOrder(tierMin);
    assert.equal((await postSketch(o.id)).status, 201);
    assert.equal((await pay('deposit', o.id, 'CRAB-DEMO-DEP-SAVED001', U.CLIENT.cookie, { savedPaymentMethodId: theirs.id })).status, 404);
    assert.equal((await pay('deposit', o.id, 'CRAB-DEMO-DEP-SAVED002', U.CLIENT.cookie, { savedPaymentMethodId: expired.id })).status, 422);
    assert.equal((await pay('deposit', o.id, 'CARD 4242 4242 4242 4242')).status, 422);
    assert.equal((await pay('deposit', o.id, 'CRAB-DEMO-DEP-SAVED003', U.CLIENT.cookie, { cvv: '123' })).status, 422);
    assert.equal((await getOrder(o.id, U.CLIENT.cookie)).json.depositPaid, false); // nothing was charged
    // The order's artist cannot pay with the client's card either (not the client: 403).
    assert.equal((await pay('deposit', o.id, 'CRAB-DEMO-DEP-SAVED004', U.ARTIST.cookie, { savedPaymentMethodId: mine.json.id })).status, 403);

    const paid = await pay('deposit', o.id, 'CRAB-DEMO-DEP-SAVED005', U.CLIENT.cookie, { savedPaymentMethodId: mine.json.id });
    assert.equal(paid.status, 200, paid.text);
    assert.equal(paid.json.status, 'IN_PROGRESS');

    const f = await inProgressOrder();
    assert.equal((await post(f.id, 'deliverable', deliverable(`deliverables/audit-${RUN}/${f.id}.png`), U.ARTIST.cookie)).status, 201);
    assert.equal((await pay('final', f.id, 'CRAB-DEMO-FIN-SAVED001', U.CLIENT.cookie, { savedPaymentMethodId: theirs.id })).status, 404);
    const fin = await pay('final', f.id, 'CRAB-DEMO-FIN-SAVED002', U.CLIENT.cookie, { savedPaymentMethodId: mine.json.id });
    assert.equal(fin.status, 200, fin.text);
  });
});

// ===========================================================================
describe('10. Sketch-first deposit, one-revision minimum, up to 5 reference pictures', () => {
  const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  /** A PNG header claiming the given size (enough for the type and size checks). */
  const pngOfSize = (w, h) => {
    const b = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]).copy(b);
    b.write('IHDR', 12, 'latin1');
    b.writeUInt32BE(w, 16);
    b.writeUInt32BE(h, 20);
    return `data:image/png;base64,${b.toString('base64')}`;
  };
  const sketch = (id, previewAssetUrl, cookie = U.ARTIST.cookie) => post(id, 'updates', { updateType: 'SKETCH', notes: 'Initial sketch', previewAssetUrl }, cookie);
  const revision = (id, body) => post(id, 'updates', { updateType: 'REVISION_NOTE', notes: 'Please adjust', ...body }, U.CLIENT.cookie);

  it('deposit is refused (409) until the artist posts the initial sketch; then it moves straight to IN_PROGRESS', async () => {
    const o = await newOrder(tierMain);
    const early = await pay('deposit', o.id, 'pi_gate_1');
    assert.equal(early.status, 409);
    assert.match(early.json.error.message, /sketch/i);
    let now = (await getOrder(o.id, U.CLIENT.cookie)).json;
    assert.deepEqual([now.status, now.depositPaid, now.sketchApproved], ['PENDING_DEPOSIT', false, false]);

    // Only the order's artist posts the sketch, and only a SKETCH before the deposit.
    assert.equal((await sketch(o.id, PNG_1PX, U.CLIENT.cookie)).status, 403);
    assert.equal((await sketch(o.id, PNG_1PX, U.ARTIST2.cookie)).status, 403);
    assert.equal((await post(o.id, 'updates', { updateType: 'BONUS_WIP', notes: 'early' }, U.ARTIST.cookie)).status, 409);
    // An uploaded sketch must be a reduced-resolution preview.
    assert.equal((await sketch(o.id, pngOfSize(2400, 1800))).status, 422);
    assert.equal((await pay('deposit', o.id, 'pi_gate_2')).status, 409, 'rejected sketches do not count');

    const posted = await sketch(o.id, pngOfSize(960, 720));
    assert.equal(posted.status, 201, posted.text);
    assert.equal(posted.json.previewAssetUrl, pngOfSize(960, 720));
    assert.deepEqual(posted.json.referenceImages, []);
    now = (await getOrder(o.id, U.CLIENT.cookie)).json;
    assert.deepEqual([now.status, now.nextUpdateDueAt], ['PENDING_DEPOSIT', null], 'the WIP clock starts with the deposit');
    assert.equal((await call('GET /api/orders/{id}/updates', `/api/orders/${o.id}/updates`, { cookie: U.CLIENT.cookie })).json.items.length, 1);

    const paid = await pay('deposit', o.id, 'pi_gate_3');
    assert.equal(paid.status, 200, paid.text);
    assert.deepEqual([paid.json.status, paid.json.depositPaid, paid.json.sketchApproved], ['IN_PROGRESS', true, true]);
    assert.ok(paid.json.nextUpdateDueAt);
    assert.equal((await transition(o.id, 'APPROVE_SKETCH', U.CLIENT.cookie)).status, 409);
  });

  it('tiers need at least one revision: maxRevisions 0 → 422 on create and update; 1 is fine', async () => {
    const body = { title: 'Zero rev tier', description: 'Audit tier', mediumSummary: 'Ink', basePriceCents: 500, estimatedTurnaroundDays: 5, updateIntervalDays: 2 };
    const zero = await call('POST /api/tiers', '/api/tiers', { cookie: U.ARTIST.cookie, body: { ...body, maxRevisions: 0 } });
    assert.equal(zero.status, 422);
    assert.ok(zero.json.error.details.some((d) => d.field === 'maxRevisions'));
    const one = await call('POST /api/tiers', '/api/tiers', { cookie: U.ARTIST.cookie, body: { ...body, maxRevisions: 1 } });
    assert.equal(one.status, 201, one.text);
    const patch = (maxRevisions) => call('PATCH /api/tiers/{id}', `/api/tiers/${one.json.id}`, { cookie: U.ARTIST.cookie, body: { maxRevisions } });
    assert.equal((await patch(0)).status, 422);
    assert.equal((await patch(-1)).status, 422);
    assert.equal((await patch(3)).status, 200);
    // The database refuses it too.
    await assert.rejects(db.query('UPDATE commission_tiers SET max_revisions = 0 WHERE id = $1', [one.json.id]), /chk_commission_tiers_max_revisions/);
  });

  it('a revision note carries up to 5 reference pictures (https or uploaded); a 6th, wrong types or wrong schemes → 422', async () => {
    const o = await inProgressOrder(); // tierMain: 2 revisions
    const big = `data:image/jpeg;base64,/9j/4AAQ${'A'.repeat(250_000)}`;
    const five = [PNG_1PX, 'https://cdn.example.com/ref-1.png', big, 'https://cdn.example.com/ref-2.jpg', big];

    const rejected = [
      { referenceImages: [...five, PNG_1PX] }, // 6 pictures
      { referenceImages: five, previewAssetUrl: 'https://cdn.example.com/extra.png' }, // 5 + 1
      { referenceImages: ['http://cdn.example.com/plain-http.png'] },
      { referenceImages: ['javascript:alert(1)'] },
      { referenceImages: ['data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9ImFsZXJ0KDEpIi8+'] },
      { referenceImages: [`data:image/png;base64,${Buffer.from('<script>alert(1)</script>').toString('base64')}`] },
      { referenceImages: 'https://cdn.example.com/not-an-array.png' },
      { referenceImages: [42] },
    ];
    for (const body of rejected) {
      const r = await revision(o.id, body);
      assert.equal(r.status, 422, JSON.stringify(body).slice(0, 80));
    }
    const onSketch = await post(o.id, 'updates', { updateType: 'WIP_PROGRESS', notes: 'wip', referenceImages: [PNG_1PX] }, U.ARTIST.cookie);
    assert.equal(onSketch.status, 422, 'only a REVISION_NOTE carries reference pictures');
    assert.equal((await getOrder(o.id, U.CLIENT.cookie)).json.revisionsUsed, 0, 'rejected notes use no revision');

    const ok = await revision(o.id, { referenceImages: five }); // ~0.5 MB body
    assert.equal(ok.status, 201, ok.text.slice(0, 200));
    assert.deepEqual(ok.json.referenceImages, five);
    const mixed = await revision(o.id, { referenceImages: five.slice(0, 4), previewAssetUrl: 'https://cdn.example.com/legacy-link.png' });
    assert.equal(mixed.status, 201, 'the old single link still works and counts toward the 5');
    assert.equal(mixed.json.previewAssetUrl, 'https://cdn.example.com/legacy-link.png');

    const listed = (await call('GET /api/orders/{id}/updates', `/api/orders/${o.id}/updates?updateType=REVISION_NOTE`, { cookie: U.ARTIST.cookie })).json.items;
    assert.deepEqual(listed.map((u) => u.referenceImages.length), [5, 4]);
    assert.deepEqual(listed[0].referenceImages, five, 'kept in the order they were sent');
    const { rows } = await db.query(
      'SELECT COUNT(*)::int AS n FROM order_update_images i JOIN order_updates u ON u.id = i.update_id WHERE u.order_id = $1',
      [o.id],
    );
    assert.equal(rows[0].n, 9);
    // The database caps it at 5 per update as well.
    await assert.rejects(
      db.query("INSERT INTO order_update_images (update_id, position, image_src) VALUES ($1, 5, 'https://cdn.example.com/6.png')", [ok.json.id]),
      /chk_order_update_images_position/,
    );
    // Outsiders still cannot post or read.
    assert.equal((await post(o.id, 'updates', { updateType: 'REVISION_NOTE', notes: 'x', referenceImages: [PNG_1PX] }, U.OUTSIDER.cookie)).status, 403);
    assert.equal((await call('GET /api/orders/{id}/updates', `/api/orders/${o.id}/updates`, { cookie: U.OUTSIDER.cookie })).status, 403);
  });
});

// ===========================================================================
describe('11. Final piece uploads: watermarked preview, private file, gated download', () => {
  const PREVIEW = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  /** PNG bytes claiming the given size, padded so the payload is realistic. */
  const pngBytes = (w, h, pad = 0) => {
    const b = Buffer.alloc(33 + pad);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]).copy(b);
    b.write('IHDR', 12, 'latin1');
    b.writeUInt32BE(w, 16);
    b.writeUInt32BE(h, 20);
    for (let i = 33; i < b.length; i += 1) b[i] = (i * 31) & 0xff;
    return b;
  };
  const dataUrl = (bytes) => `data:image/png;base64,${bytes.toString('base64')}`;
  const FINAL = pngBytes(2400, 1800, 60000);
  const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
  const file = (id, cookie, q = '') => call('GET /api/orders/{id}/deliverable/file', `/api/orders/${id}/deliverable/file${q}`, { cookie });

  it('upload mode: the server stores the bytes, computes the SHA-256 and the storage key; no manual key or hash', async () => {
    const o = await inProgressOrder();
    const r = await post(o.id, 'deliverable', { watermarkPreviewUrl: PREVIEW, finalImage: dataUrl(FINAL) }, U.ARTIST.cookie);
    assert.equal(r.status, 201, r.text.slice(0, 200));
    assert.equal(r.json.watermarkPreviewUrl, PREVIEW);
    assert.equal(r.json.finalAssetKey, `uploads/orders/${o.id}/final.png`);
    assert.equal(r.json.finalFileSha256, sha(FINAL));
    assert.deepEqual(r.json.finalFile, { mimeType: 'image/png', byteSize: FINAL.length, width: 2400, height: 1800 });
    assert.equal(r.json.finalAssetUrl, null);
    const { rows } = await db.query(
      'SELECT f.byte_size, f.content FROM order_deliverable_files f JOIN order_deliverables d ON d.id = f.deliverable_id WHERE d.order_id = $1',
      [o.id],
    );
    assert.equal(rows.length, 1);
    assert.ok(rows[0].content.equals(FINAL));

    // Before the final payment: the client and admin see only the preview; nobody downloads.
    for (const v of [await getDeliv(o.id, U.CLIENT.cookie), await getOrder(o.id, U.CLIENT.cookie), await getDeliv(o.id, U.ADMIN.cookie)]) {
      assert.ok(!v.text.includes(sha(FINAL)), 'hash leaked before payment');
      assert.ok(!v.text.includes(FINAL.toString('base64').slice(100, 200)), 'bytes leaked before payment');
    }
    const locked = (await getDeliv(o.id, U.CLIENT.cookie)).json;
    assert.deepEqual([locked.unlocked, locked.finalAssetKey, locked.finalFile, locked.finalAssetUrl, locked.finalFileSha256], [false, null, null, null, null]);
    assert.equal(locked.watermarkPreviewUrl, PREVIEW);
    for (const cookie of [U.CLIENT.cookie, U.ADMIN.cookie, U.OUTSIDER.cookie, U.ARTIST2.cookie]) {
      const d = await file(o.id, cookie);
      assert.equal(d.status, 403);
      assert.ok(!d.bytes.includes(FINAL.subarray(33, 1033)));
    }
    assert.equal((await file(o.id)).status, 401);
    // The artist sees their own upload, unwatermarked, before the payment.
    const own = await file(o.id, U.ARTIST.cookie);
    assert.equal(own.status, 200);
    assert.ok(own.bytes.equals(FINAL));
    assert.equal(own.headers.get('cache-control'), 'private, no-store');

    // After the final payment: the client and the artist download the exact bytes; nobody else.
    const paid = await pay('final', o.id, randomRef());
    assert.equal(paid.status, 200, paid.text);
    assert.equal(paid.json.order.status, 'COMPLETED');
    assert.deepEqual(paid.json.deliverable.finalFile, { mimeType: 'image/png', byteSize: FINAL.length, width: 2400, height: 1800 });
    for (const cookie of [U.CLIENT.cookie, U.ARTIST.cookie]) {
      const d = await file(o.id, cookie);
      assert.equal(d.status, 200);
      assert.ok(d.bytes.equals(FINAL), 'the exact uploaded bytes');
      assert.equal(d.headers.get('cache-control'), 'private, no-store');
      assert.equal(d.headers.get('x-content-type-options'), 'nosniff');
      assert.match(d.headers.get('content-disposition'), /^inline; filename="crabink-order-[0-9a-f]{8}-final\.png"$/);
    }
    const dl = await file(o.id, U.CLIENT.cookie, '?download=true');
    assert.match(dl.headers.get('content-disposition'), /^attachment; filename="crabink-order-[0-9a-f]{8}-final\.png"$/);
    for (const cookie of [U.ADMIN.cookie, U.OUTSIDER.cookie, U.ARTIST2.cookie]) {
      assert.equal((await file(o.id, cookie)).status, 403);
    }
    const unlocked = (await getDeliv(o.id, U.CLIENT.cookie, '?requireUnlocked=true')).json;
    assert.equal(unlocked.finalFileSha256, sha(FINAL));
    assert.equal(unlocked.finalFile.byteSize, FINAL.length);
  });

  it('link mode: an https link stays hidden until paid; the file endpoint then answers 404 (nothing uploaded)', async () => {
    const o = await inProgressOrder();
    const link = `https://files.example.com/audit-${RUN}/final.png`;
    const r = await post(o.id, 'deliverable', { watermarkPreviewUrl: PREVIEW, finalAssetUrl: link }, U.ARTIST.cookie);
    assert.equal(r.status, 201, r.text.slice(0, 200));
    assert.equal(r.json.finalAssetUrl, link);
    assert.equal(r.json.finalFile, null);
    assert.equal(r.json.finalAssetKey, `links/orders/${o.id}/final`);
    const before = await getDeliv(o.id, U.CLIENT.cookie);
    assert.equal(before.json.finalAssetUrl, null);
    assert.ok(!before.text.includes(link));
    assert.ok(!(await getOrder(o.id, U.ADMIN.cookie)).text.includes(link));
    assert.equal((await pay('final', o.id, randomRef())).status, 200);
    assert.equal((await getDeliv(o.id, U.CLIENT.cookie)).json.finalAssetUrl, link);
    assert.equal((await file(o.id, U.CLIENT.cookie)).status, 404);
  });

  it('existing callers: a storage key + hash still works; its file endpoint answers 404 after payment', async () => {
    const o = await inProgressOrder();
    assert.equal((await post(o.id, 'deliverable', deliverable(`${SECRET_KEY}.legacy`), U.ARTIST.cookie)).status, 201);
    assert.equal((await file(o.id, U.CLIENT.cookie)).status, 403);
    assert.equal((await pay('final', o.id, randomRef())).status, 200);
    assert.equal((await file(o.id, U.CLIENT.cookie)).status, 404);
  });

  it('rejects missing/duplicate sources, fake or oversized images, client-sent hashes and http links (422); the order stays IN_PROGRESS', async () => {
    const o = await inProgressOrder();
    const big = pngBytes(4000, 3000, 8 * 1024 * 1024); // > 8 MiB decoded
    const bodies = [
      { watermarkPreviewUrl: PREVIEW },
      { watermarkPreviewUrl: PREVIEW, finalImage: dataUrl(FINAL), finalAssetUrl: 'https://files.example.com/x.png' },
      { watermarkPreviewUrl: PREVIEW, finalImage: dataUrl(FINAL), finalAssetKey: 'deliverables/x.png' },
      { watermarkPreviewUrl: PREVIEW, finalImage: dataUrl(FINAL), finalFileSha256: SECRET_SHA },
      { watermarkPreviewUrl: PREVIEW, finalImage: `data:image/png;base64,${Buffer.from('not an image at all').toString('base64')}` },
      { watermarkPreviewUrl: PREVIEW, finalImage: 'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9ImFsZXJ0KDEpIi8+' },
      { watermarkPreviewUrl: PREVIEW, finalImage: dataUrl(big) },
      { watermarkPreviewUrl: dataUrl(pngBytes(2400, 1800)), finalImage: dataUrl(FINAL) }, // preview must be ≤ 1024 px
      { watermarkPreviewUrl: PREVIEW, finalAssetUrl: 'http://files.example.com/x.png' },
      { watermarkPreviewUrl: 'javascript:alert(1)', finalImage: dataUrl(FINAL) },
    ];
    for (const body of bodies) {
      const r = await post(o.id, 'deliverable', body, U.ARTIST.cookie);
      assert.equal(r.status, 422, `${Object.keys(body).join('+')}: ${r.text.slice(0, 160)}`);
    }
    // Only the order's artist uploads.
    assert.equal((await post(o.id, 'deliverable', { watermarkPreviewUrl: PREVIEW, finalImage: dataUrl(FINAL) }, U.CLIENT.cookie)).status, 403);
    assert.equal((await post(o.id, 'deliverable', { watermarkPreviewUrl: PREVIEW, finalImage: dataUrl(FINAL) }, U.ARTIST2.cookie)).status, 403);
    assert.equal((await getOrder(o.id, U.ARTIST.cookie)).json.status, 'IN_PROGRESS');
  });
});

// ===========================================================================
describe('12. Account funds, artist payouts, archive & delete', () => {
  const wallet = (cookie) => call('GET /api/wallet', '/api/wallet', { cookie });
  const ledger = (cookie, q = '') => call('GET /api/wallet/transactions', `/api/wallet/transactions${q}`, { cookie });
  const topUp = (amountCents, cookie = U.CLIENT.cookie, extra = {}) =>
    call('POST /api/wallet/top-ups', '/api/wallet/top-ups', { cookie, body: { amountCents, paymentReference: `CRAB-DEMO-TOP-${randomRef()}`, newCard: TOP_UP_CARD, ...extra } });
  const balance = async (cookie) => (await wallet(cookie)).json.balanceCents;
  const fundsPay = (kind, id, cookie = U.CLIENT.cookie) => pay(kind, id, `CRAB-DEMO-${randomRef()}`, cookie, { paymentSource: 'ACCOUNT_FUNDS' });
  const archive = (id, cookie) => call('PUT /api/orders/{id}/archive', `/api/orders/${id}/archive`, { cookie });
  const unarchive = (id, cookie) => call('DELETE /api/orders/{id}/archive', `/api/orders/${id}/archive`, { cookie });
  const remove = (id, cookie) => call('DELETE /api/orders/{id}', `/api/orders/${id}`, { cookie });
  const listIds = async (cookie, q = '') => (await call('GET /api/orders', `/api/orders?limit=100${q}`, { cookie })).json.items.map((o) => o.id);
  /** Sets a balance directly (test setup only), creating the row if needed. */
  const setBalance = (userId, cents) => db.query(
    `INSERT INTO user_wallets (user_id, balance_cents) VALUES ($1, $2)
     ON CONFLICT (user_id) DO UPDATE SET balance_cents = EXCLUDED.balance_cents`,
    [userId, cents],
  );

  it('top-ups: presets or custom amounts for CLIENT/BOTH only; bounded; never card data; capped balance', async () => {
    await setBalance(U.CLIENT.id, 0);
    const w = await wallet(U.CLIENT.cookie);
    assert.deepEqual([w.json.balanceCents, w.json.canAddFunds, w.json.currency], [0, true, 'USD']);
    assert.equal((await wallet(U.ARTIST.cookie)).json.canAddFunds, false);
    assert.equal((await wallet(U.ADMIN.cookie)).status, 403);
    assert.equal((await wallet()).status, 401);

    for (const preset of [1000, 2000, 5000]) assert.equal((await topUp(preset)).status, 201);
    const custom = await topUp(1234);
    assert.equal(custom.status, 201);
    assert.equal(custom.json.wallet.balanceCents, 9234);
    assert.deepEqual([custom.json.transaction.kind, custom.json.transaction.method, custom.json.transaction.balanceChangeCents], ['TOP_UP', 'CARD', 1234]);

    assert.equal((await topUp(1000, U.ARTIST.cookie)).status, 403, 'seller-only accounts receive payouts but cannot add funds');
    assert.equal((await topUp(1000, U.ADMIN.cookie)).status, 403);
    for (const [amount, extra] of [[99, {}], [100001, {}], [10.5, {}], [1000, { paymentReference: 'x 4242424242424242' }], [1000, { cvc: '123' }], [1000, { userId: U.OUTSIDER.id }]]) {
      assert.equal((await topUp(amount, U.CLIENT.cookie, extra)).status, 422, `${amount} ${JSON.stringify(extra)}`);
    }
    assert.equal(await balance(U.CLIENT.cookie), 9234, 'rejected top-ups change nothing');

    // Over the cap → 409, nothing changes.
    await setBalance(U.CLIENT.id, 999500);
    const over = await topUp(1000);
    assert.equal(over.status, 409);
    assert.equal(await balance(U.CLIENT.cookie), 999500);
    await setBalance(U.CLIENT.id, 0);

    const mine = (await ledger(U.CLIENT.cookie, '?kind=TOP_UP')).json.items;
    assert.deepEqual(mine.slice(0, 4).map((t) => t.amountCents), [1234, 5000, 2000, 1000]);
    assert.equal((await ledger(U.OUTSIDER.cookie, '?kind=TOP_UP')).json.items.length, 0, 'ledger is per user');
    assert.equal((await ledger(U.CLIENT.cookie, '?kind=BONUS')).status, 422);
  });

  it('pay with account funds: too little → 409 INSUFFICIENT_FUNDS and nothing changes; enough → debited, artist credited, both ledgers', async () => {
    const o = await newOrder(tierMain);
    assert.equal((await postSketch(o.id)).status, 201);
    await setBalance(U.CLIENT.id, 4999); // deposit is 5000
    const artistBefore = await balance(U.ARTIST.cookie);

    const short = await fundsPay('deposit', o.id);
    assert.equal(short.status, 409);
    assert.equal(short.json.error.code, 'INSUFFICIENT_FUNDS');
    assert.match(short.json.error.message, /\$50\.00.*\$49\.99/);
    assert.equal((await getOrder(o.id, U.CLIENT.cookie)).json.status, 'PENDING_DEPOSIT');
    assert.equal(await balance(U.CLIENT.cookie), 4999);
    assert.equal(await balance(U.ARTIST.cookie), artistBefore);
    const none = await db.query('SELECT COUNT(*)::int AS n FROM wallet_transactions WHERE order_id = $1', [o.id]);
    assert.equal(none.rows[0].n, 0);

    // A saved card cannot be combined with account funds.
    assert.equal((await pay('deposit', o.id, 'CRAB-DEMO-MIX1', U.CLIENT.cookie, { paymentSource: 'ACCOUNT_FUNDS', savedPaymentMethodId: U.CLIENT.id })).status, 422);

    assert.equal((await topUp(1000)).status, 201);
    const ok = await fundsPay('deposit', o.id);
    assert.equal(ok.status, 200, ok.text);
    assert.equal(ok.json.status, 'IN_PROGRESS');
    assert.equal(await balance(U.CLIENT.cookie), 999);
    assert.equal(await balance(U.ARTIST.cookie), artistBefore + 5000);

    const payout = (await ledger(U.ARTIST.cookie, '?kind=PAYOUT')).json.items.find((t) => t.orderId === o.id);
    assert.deepEqual(
      [payout.stage, payout.amountCents, payout.balanceChangeCents, payout.pieceTitle, payout.counterpartyName, payout.method],
      ['DEPOSIT', 5000, 5000, 'Audit tier 10001', 'Audit CLIENT', null],
    );
    const payment = (await ledger(U.CLIENT.cookie, '?kind=PAYMENT')).json.items.find((t) => t.orderId === o.id);
    assert.deepEqual([payment.method, payment.balanceChangeCents, payment.counterpartyName], ['ACCOUNT_FUNDS', -5000, 'Audit ARTIST']);
    // The artist's earnings are not visible to anyone else.
    assert.ok(!(await ledger(U.OUTSIDER.cookie)).text.includes(o.id));

    // Final balance by card: the artist is credited, the client's balance is untouched.
    assert.equal((await post(o.id, 'deliverable', deliverable(`deliverables/audit-${RUN}/funds-${o.id}.png`), U.ARTIST.cookie)).status, 201);
    assert.equal((await pay('final', o.id, `CRAB-DEMO-${randomRef()}`)).status, 200);
    assert.equal(await balance(U.CLIENT.cookie), 999);
    assert.equal(await balance(U.ARTIST.cookie), artistBefore + 5000 + 5001);
    const stages = (await ledger(U.ARTIST.cookie, '?kind=PAYOUT')).json.items.filter((t) => t.orderId === o.id).map((t) => t.stage);
    assert.deepEqual(stages, ['FINAL', 'DEPOSIT']);
    const card = (await ledger(U.CLIENT.cookie, '?kind=PAYMENT')).json.items.find((t) => t.orderId === o.id && t.stage === 'FINAL');
    assert.deepEqual([card.method, card.balanceChangeCents], ['CARD', 0]);
  });

  it('two concurrent fund payments that only one balance can cover → exactly one 200; the balance never goes negative', async () => {
    const [a, b] = [await newOrder(tierMin), await newOrder(tierMin)]; // deposit 50 cents each
    for (const o of [a, b]) assert.equal((await postSketch(o.id)).status, 201);
    await setBalance(U.CLIENT.id, 50);
    const rs = await Promise.all([fundsPay('deposit', a.id), fundsPay('deposit', b.id)]);
    assert.deepEqual(rs.map((r) => r.status).sort(), [200, 409]);
    assert.equal(rs.find((r) => r.status === 409).json.error.code, 'INSUFFICIENT_FUNDS');
    assert.equal(await balance(U.CLIENT.cookie), 0);
  });

  it('archive: closed orders only (409 while open), per user, listed with ?archived=true, restorable; outsiders and admins 403', async () => {
    const open = await inProgressOrder();
    assert.equal((await archive(open.id, U.CLIENT.cookie)).status, 409);
    assert.equal((await remove(open.id, U.ARTIST.cookie)).status, 409);
    const pending = await newOrder(tierMain);
    assert.equal((await archive(pending.id, U.CLIENT.cookie)).status, 409);

    const done = await inProgressOrder();
    assert.equal((await post(done.id, 'deliverable', deliverable(`deliverables/audit-${RUN}/arch-${done.id}.png`), U.ARTIST.cookie)).status, 201);
    assert.equal((await archive(done.id, U.CLIENT.cookie)).status, 409, 'AWAITING_FINAL_PAYMENT is still open');
    assert.equal((await pay('final', done.id, randomRef())).status, 200);

    assert.equal((await archive(done.id, U.OUTSIDER.cookie)).status, 403);
    assert.equal((await archive(done.id, U.ADMIN.cookie)).status, 403);
    const r = await archive(done.id, U.CLIENT.cookie);
    assert.deepEqual([r.status, r.json], [200, { orderId: done.id, archived: true }]);
    assert.equal((await archive(done.id, U.CLIENT.cookie)).status, 200, 'idempotent');
    assert.ok(!(await listIds(U.CLIENT.cookie)).includes(done.id));
    assert.ok((await listIds(U.CLIENT.cookie, '&archived=true')).includes(done.id));
    assert.ok(!(await listIds(U.CLIENT.cookie, '&archived=true')).includes(open.id));
    assert.ok((await listIds(U.ARTIST.cookie)).includes(done.id), "the artist's list is unaffected");
    assert.equal((await getOrder(done.id, U.CLIENT.cookie)).json.archived, true, 'still viewable');
    assert.equal((await getOrder(done.id, U.ARTIST.cookie)).json.archived, false);
    assert.equal((await getOrder(done.id, U.ADMIN.cookie)).json.archived, false);
    assert.equal((await call('GET /api/orders', '/api/orders?archived=maybe', { cookie: U.CLIENT.cookie })).status, 422);

    const back = await unarchive(done.id, U.CLIENT.cookie);
    assert.deepEqual(back.json, { orderId: done.id, archived: false });
    assert.ok((await listIds(U.CLIENT.cookie)).includes(done.id));
  });

  it('delete: permanent for the caller (404 everywhere), kept for the other party; paid orders stay stored', async () => {
    const done = await inProgressOrder();
    assert.equal((await post(done.id, 'deliverable', deliverable(`deliverables/audit-${RUN}/del-${done.id}.png`), U.ARTIST.cookie)).status, 201);
    assert.equal((await pay('final', done.id, randomRef())).status, 200);
    assert.equal((await remove(done.id, U.OUTSIDER.cookie)).status, 403);
    assert.equal((await archive(done.id, U.CLIENT.cookie)).status, 200);

    const del = await remove(done.id, U.CLIENT.cookie);
    assert.equal(del.status, 204);
    for (const [r, label] of [
      [await getOrder(done.id, U.CLIENT.cookie), 'GET order'],
      [await call('GET /api/orders/{id}/updates', `/api/orders/${done.id}/updates`, { cookie: U.CLIENT.cookie }), 'updates'],
      [await getDeliv(done.id, U.CLIENT.cookie), 'deliverable'],
      [await call('GET /api/orders/{id}/deliverable/file', `/api/orders/${done.id}/deliverable/file`, { cookie: U.CLIENT.cookie }), 'file'],
      [await unarchive(done.id, U.CLIENT.cookie), 'unarchive'],
      [await remove(done.id, U.CLIENT.cookie), 'delete again'],
      [await openDispute(done.id), 'dispute'],
    ]) assert.equal(r.status, 404, label);
    assert.ok(!(await listIds(U.CLIENT.cookie)).includes(done.id));
    assert.ok(!(await listIds(U.CLIENT.cookie, '&archived=true')).includes(done.id));
    assert.equal((await getOrder(done.id, U.ARTIST.cookie)).status, 200, 'still there for the artist');

    // Both delete a paid order: it stays stored (funds ledger), hidden from both.
    assert.equal((await remove(done.id, U.ARTIST.cookie)).status, 204);
    assert.equal((await getOrder(done.id, U.ARTIST.cookie)).status, 404);
    const kept = await db.query('SELECT COUNT(*)::int AS n FROM commission_orders WHERE id = $1', [done.id]);
    assert.equal(kept.rows[0].n, 1);
    assert.ok((await ledger(U.ARTIST.cookie, '?kind=PAYOUT')).json.items.some((t) => t.orderId === done.id), 'earnings history survives');
  });

  it('delete: a never-paid cancelled order deleted by both parties is removed with its child records, in one transaction', async () => {
    const o = await newOrder(tierMain);
    assert.equal((await postSketch(o.id)).status, 201);
    assert.equal((await transition(o.id, 'CANCEL', U.CLIENT.cookie)).status, 200);
    assert.equal((await remove(o.id, U.CLIENT.cookie)).status, 204);
    assert.equal((await db.query('SELECT COUNT(*)::int AS n FROM commission_orders WHERE id = $1', [o.id])).rows[0].n, 1, 'kept while the artist still has it');
    assert.equal((await remove(o.id, U.ARTIST.cookie)).status, 204);
    const gone = await db.query(
      `SELECT (SELECT COUNT(*)::int FROM commission_orders WHERE id = $1) AS orders,
              (SELECT COUNT(*)::int FROM order_updates WHERE order_id = $1) AS updates,
              (SELECT COUNT(*)::int FROM order_user_states WHERE order_id = $1) AS states`,
      [o.id],
    );
    assert.deepEqual(gone.rows[0], { orders: 0, updates: 0, states: 0 });
    assert.equal((await getOrder(o.id, U.ADMIN.cookie)).status, 404);
  });

  it('a disputed order can be archived but not deleted (409) until the Crab Court rules; if resumed, it comes back for both', async () => {
    const o = await disputedOrder('delivered');
    assert.equal((await archive(o.id, U.ARTIST.cookie)).status, 200);
    for (const key of ['CLIENT', 'ARTIST']) {
      const refused = await remove(o.id, U[key].cookie);
      assert.equal(refused.status, 409, key);
      assert.match(refused.json.error.message, /Crab Court/);
    }
    assert.equal((await getOrder(o.id, U.CLIENT.cookie)).status, 200, 'the dispute stays visible to both parties');
    const r = await resolve(o.id, { resolutionStatus: 'RESOLVED_RELEASE_TO_ARTIST', resolutionNotes: 'Work continues; the final payment is due.' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.order.status, 'AWAITING_FINAL_PAYMENT');
    assert.equal((await getOrder(o.id, U.CLIENT.cookie)).status, 200, 'payment is open again, so the client sees it');
    assert.ok((await listIds(U.CLIENT.cookie)).includes(o.id));
    assert.ok((await listIds(U.ARTIST.cookie)).includes(o.id));
  });
});

// ===========================================================================
describe('13. Display name, auto-close limit & order parties', () => {
  const rename = (cookie, body) => call('PATCH /api/auth/me', '/api/auth/me', { cookie, body });
  const artistPage = (key, cookie = U.CLIENT.cookie) => call('GET /api/artists/{id}', `/api/artists/${U[key].id}`, { cookie });
  const setArtist = (key, body, cookie = U[key].cookie) => call('PATCH /api/artists/{id}', `/api/artists/${U[key].id}`, { cookie, body });
  const tryOrder = (tier, cookie = U.CLIENT.cookie) =>
    call('POST /api/orders', '/api/orders', { cookie, body: { tierId: tier.id, briefSummary: `Audit cap order ${RUN} ${Math.random()}` } });
  const listedOpen = async (key, open) => {
    const res = await call('GET /api/artists', `/api/artists?q=${encodeURIComponent(U[key].username)}&acceptingCommissions=${open}&limit=50`, { cookie: U.CLIENT.cookie });
    assert.equal(res.status, 200, res.text);
    return res.json.items.some((a) => a.userId === U[key].id);
  };
  let capTier;
  const capTierFor = async () => {
    if (capTier) return capTier;
    const r = await call('POST /api/tiers', '/api/tiers', {
      cookie: U.ARTIST2.cookie,
      body: { title: 'Audit cap tier', description: 'Auto-close audit tier', mediumSummary: 'Ink', basePriceCents: 500, estimatedTurnaroundDays: 10, updateIntervalDays: 3, maxRevisions: 1 },
    });
    assert.equal(r.status, 201, r.text);
    capTier = r.json;
    return capTier;
  };

  it('display name: PATCH /api/auth/me renames only the caller; username/email stay read-only; shows on the artist page', async () => {
    assert.equal((await rename(undefined, { displayName: 'Nobody' })).status, 401);
    for (const body of [{}, { displayName: '  ' }, { displayName: 'x'.repeat(101) }, { displayName: 'A', username: 'taken' }, { displayName: 'A', email: 'a@example.com' }, { displayName: 'A', id: U.CLIENT.id }]) {
      assert.equal((await rename(U.OUTSIDER.cookie, body)).status, 422, JSON.stringify(body));
    }
    const name = `Renamed Outsider ${RUN}`;
    const ok = await rename(U.OUTSIDER.cookie, { displayName: `  ${name}  ` });
    assert.equal(ok.status, 200, ok.text);
    assert.deepEqual([ok.json.user.id, ok.json.user.displayName, ok.json.user.username], [U.OUTSIDER.id, name, U.OUTSIDER.username]);
    assert.equal((await call('GET /api/auth/me', '/api/auth/me', { cookie: U.OUTSIDER.cookie })).json.user.displayName, name);
    assert.equal((await artistPage('OUTSIDER')).json.displayName, name, 'the public artist page uses the new name');
    assert.equal((await call('GET /api/auth/me', '/api/auth/me', { cookie: U.CLIENT.cookie })).json.user.displayName, 'Audit CLIENT', 'nobody else is renamed');
  });

  it('auto-close: open orders count toward the limit; closes at the limit (409), reopens when one is cancelled', async () => {
    const tier = await capTierFor();
    const start = (await artistPage('ARTIST2')).json;
    assert.deepEqual([start.commissionCap, start.openForCommissions, start.acceptingCommissions], [null, true, true]);
    const base = start.openCommissionsCount;

    const o1 = await newOrder(tier);
    assert.equal((await artistPage('ARTIST2')).json.openCommissionsCount, base + 1);

    // Owner only, 1..100 or null.
    assert.equal((await setArtist('ARTIST2', { commissionCap: 2 }, U.CLIENT.cookie)).status, 403);
    for (const commissionCap of [0, 101, '2', 1.5]) assert.equal((await setArtist('ARTIST2', { commissionCap })).status, 422);

    const set = await setArtist('ARTIST2', { commissionCap: base + 2 });
    assert.equal(set.status, 200, set.text);
    assert.deepEqual([set.json.commissionCap, set.json.openCommissionsCount, set.json.openForCommissions], [base + 2, base + 1, true]);

    const o2 = await newOrder(tier); // fills the last slot
    const full = (await artistPage('ARTIST2')).json;
    assert.deepEqual([full.openForCommissions, full.acceptingCommissions], [false, true], 'closed by the limit; the switch itself is untouched');
    const refused = await tryOrder(tier);
    assert.equal(refused.status, 409, refused.text);
    assert.equal(await listedOpen('ARTIST2', true), false, 'not listed as open');
    assert.equal(await listedOpen('ARTIST2', false), true);

    assert.equal((await transition(o1.id, 'CANCEL', U.CLIENT.cookie)).status, 200);
    assert.equal((await artistPage('ARTIST2')).json.openForCommissions, true, 'reopens as soon as an order finishes');
    assert.equal(await listedOpen('ARTIST2', true), true);
    const o3 = await newOrder(tier);

    // A limit at or below what is already open closes availability immediately.
    const low = await setArtist('ARTIST2', { commissionCap: 1 });
    assert.deepEqual([low.json.commissionCap, low.json.openForCommissions], [1, false]);
    assert.equal((await tryOrder(tier)).status, 409);

    const off = await setArtist('ARTIST2', { commissionCap: null });
    assert.deepEqual([off.json.commissionCap, off.json.openForCommissions], [null, true]);
    // The manual switch still wins over a free slot.
    const closed = await setArtist('ARTIST2', { acceptingCommissions: false, commissionCap: 50 });
    assert.deepEqual([closed.json.openForCommissions, closed.json.commissionCap], [false, 50]);
    assert.equal((await tryOrder(tier)).status, 409);
    assert.equal((await setArtist('ARTIST2', { acceptingCommissions: true, commissionCap: null })).status, 200);

    for (const o of [o2, o3]) assert.equal((await transition(o.id, 'CANCEL', U.CLIENT.cookie)).status, 200);
  });

  it('two concurrent orders for the last free slot → exactly one 201, one 409', async () => {
    const tier = await capTierFor();
    const open = (await artistPage('ARTIST2')).json.openCommissionsCount;
    assert.equal((await setArtist('ARTIST2', { commissionCap: open + 1 })).status, 200);
    const results = await Promise.all([tryOrder(tier), tryOrder(tier, U.OUTSIDER.cookie)]);
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
    const after = (await artistPage('ARTIST2')).json;
    assert.deepEqual([after.openCommissionsCount, after.openForCommissions], [open + 1, false]);
    const made = results.find((r) => r.status === 201).json;
    assert.equal((await transition(made.id, 'CANCEL', made.clientId === U.CLIENT.id ? U.CLIENT.cookie : U.OUTSIDER.cookie)).status, 200);
    assert.equal((await setArtist('ARTIST2', { commissionCap: null })).status, 200);
  });

  it('order parties: names of both sides in the list and detail, links only to real artist pages, no emails', async () => {
    const tier = await capTierFor();
    const mine = await newOrder(tier);
    const theirs = await newOrder(tier, U.OUTSIDER.cookie);

    const detail = await getOrder(mine.id, U.CLIENT.cookie);
    assert.equal(detail.status, 200);
    assert.deepEqual(detail.json.parties.client, { id: U.CLIENT.id, username: U.CLIENT.username, displayName: 'Audit CLIENT', hasArtistProfile: false });
    assert.deepEqual([detail.json.parties.artist.id, detail.json.parties.artist.hasArtistProfile], [U.ARTIST2.id, true]);
    assert.doesNotMatch(JSON.stringify(detail.json.parties), /@example\.com/);

    const asArtist = await call('GET /api/orders', '/api/orders?role=artist&limit=100', { cookie: U.ARTIST2.cookie });
    const row = asArtist.json.items.find((o) => o.id === theirs.id);
    assert.equal(row.parties.client.id, U.OUTSIDER.id);
    assert.equal(row.parties.client.hasArtistProfile, true, 'a commissioner who also sells links to their artist page');
    assert.ok(asArtist.json.items.every((o) => o.parties && o.parties.artist.id === U.ARTIST2.id));

    const outsider = await getOrder(mine.id, U.OUTSIDER.cookie);
    assert.equal(outsider.status, 403);
    assert.equal(outsider.json.parties, undefined);

    for (const [o, cookie] of [[mine, U.CLIENT.cookie], [theirs, U.OUTSIDER.cookie]]) {
      assert.equal((await transition(o.id, 'CANCEL', cookie)).status, 200);
    }
  });
});

// ===========================================================================
describe('14. Crab Court: admin queue, refunds by payment method, COMPLETED-only assets', () => {
  const ledger = (cookie, q = '') => call('GET /api/wallet/transactions', `/api/wallet/transactions${q}`, { cookie });
  const balance = async (cookie) => (await call('GET /api/wallet', '/api/wallet', { cookie })).json.balanceCents;
  const queue = (cookie, q = '') => call('GET /api/admin/disputes', `/api/admin/disputes${q}`, { cookie });
  const setBalance = (userId, cents) => db.query(
    `INSERT INTO user_wallets (user_id, balance_cents) VALUES ($1, $2)
     ON CONFLICT (user_id) DO UPDATE SET balance_cents = EXCLUDED.balance_cents`,
    [userId, cents],
  );
  const NOTES = 'Refund approved by the Crab Court after review.';
  /** In progress, deposit paid from the client's CrabInk balance, then disputed. */
  const fundsDisputedOrder = async () => {
    const o = await newOrder(tierMain);
    assert.equal((await postSketch(o.id)).status, 201);
    await setBalance(U.CLIENT.id, o.depositAmountCents);
    const paid = await pay('deposit', o.id, randomRef(), U.CLIENT.cookie, { paymentSource: 'ACCOUNT_FUNDS' });
    assert.equal(paid.status, 200, paid.text);
    assert.equal((await openDispute(o.id)).status, 201);
    return o;
  };
  const refundRows = async (orderId) => (await db.query(
    "SELECT user_id, method, amount_cents FROM wallet_transactions WHERE order_id = $1 AND kind = 'REFUND' ORDER BY method NULLS LAST",
    [orderId],
  )).rows;

  it('GET /api/admin/disputes: 401/403 for everyone but ADMIN; lists the dispute with parties, how it was paid, and the refund preview', async () => {
    const o = await disputedOrder('delivered'); // deposit paid by card
    assert.equal((await queue()).status, 401);
    for (const key of ['CLIENT', 'ARTIST', 'OUTSIDER']) assert.equal((await queue(U[key].cookie)).status, 403, key);
    assert.equal((await queue(U.ADMIN.cookie, '?status=DISMISSED')).status, 422);
    assert.equal((await queue(U.ADMIN.cookie, '?status[$ne]=OPEN')).status, 422);

    const res = await queue(U.ADMIN.cookie, '?status=OPEN&limit=100');
    assert.equal(res.status, 200, res.text);
    const item = res.json.items.find((i) => i.order.id === o.id);
    assert.ok(item, 'the new dispute is in the queue');
    assert.equal(item.dispute.resolutionStatus, 'OPEN');
    assert.equal(item.order.status, 'DISPUTED');
    assert.equal(item.order.hasDeliverable, true);
    assert.deepEqual([item.parties.client.id, item.parties.artist.id], [U.CLIENT.id, U.ARTIST.id]);
    assert.deepEqual(item.payments.map((p) => [p.stage, p.method, p.amountCents]), [['DEPOSIT', 'CARD', o.depositAmountCents]]);
    assert.deepEqual(item.refundPreview.full, [{ stage: 'DEPOSIT', amountCents: o.depositAmountCents, destination: 'CARD' }]);
    assert.deepEqual(item.refundPreview.partial, [{ stage: 'DEPOSIT', amountCents: Math.floor(o.depositAmountCents / 2), destination: 'CARD' }]);
    assert.equal(/@example\.com/.test(res.text), false, 'never an email address');

    const r = await resolve(o.id, { resolutionStatus: 'DISMISSED', resolutionNotes: 'Dismissed: delivered as briefed.' });
    assert.equal(r.status, 200, r.text);
    assert.equal((await queue(U.ADMIN.cookie, '?limit=100')).json.items.some((i) => i.order.id === o.id), false, 'resolved disputes leave the queue');
  });

  it('RESOLVED_REFUND of an account-funds deposit: back to the buyer CrabInk balance, taken from the artist, REFUND on both ledgers', async () => {
    const o = await fundsDisputedOrder();
    const clientBefore = await balance(U.CLIENT.cookie);
    const artistBefore = await balance(U.ARTIST.cookie);
    const r = await resolve(o.id, { resolutionStatus: 'RESOLVED_REFUND', resolutionNotes: NOTES });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.order.status, 'CANCELLED');
    assert.deepEqual(r.json.refunds, [{ stage: 'DEPOSIT', amountCents: o.depositAmountCents, destination: 'ACCOUNT_FUNDS' }]);
    assert.equal(await balance(U.CLIENT.cookie), clientBefore + o.depositAmountCents);
    assert.equal(await balance(U.ARTIST.cookie), artistBefore - o.depositAmountCents);

    const mine = (await ledger(U.CLIENT.cookie, '?kind=REFUND')).json.items.find((t) => t.orderId === o.id);
    assert.deepEqual([mine.method, mine.amountCents, mine.balanceChangeCents, mine.counterpartyName], ['ACCOUNT_FUNDS', o.depositAmountCents, o.depositAmountCents, 'Audit ARTIST']);
    const theirs = (await ledger(U.ARTIST.cookie, '?kind=REFUND')).json.items.find((t) => t.orderId === o.id);
    assert.deepEqual([theirs.method, theirs.balanceChangeCents, theirs.counterpartyName], [null, -o.depositAmountCents, 'Audit CLIENT']);
    assert.equal((await refundRows(o.id)).length, 2);
  });

  it('card payments are refunded to the card (buyer balance unchanged); RESOLVED_PARTIAL_REFUND returns half', async () => {
    const o = await disputedOrder('delivered');
    const clientBefore = await balance(U.CLIENT.cookie);
    const artistBefore = await balance(U.ARTIST.cookie);
    const half = Math.floor(o.depositAmountCents / 2);
    const r = await resolve(o.id, { resolutionStatus: 'RESOLVED_PARTIAL_REFUND', resolutionNotes: NOTES });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json.refunds, [{ stage: 'DEPOSIT', amountCents: half, destination: 'CARD' }]);
    assert.equal(await balance(U.CLIENT.cookie), clientBefore, 'a card refund never lands in the CrabInk balance');
    assert.equal(await balance(U.ARTIST.cookie), artistBefore - half);
    const mine = (await ledger(U.CLIENT.cookie, '?kind=REFUND')).json.items.find((t) => t.orderId === o.id);
    assert.deepEqual([mine.method, mine.amountCents, mine.balanceChangeCents], ['CARD', half, 0]);
  });

  it('the artist balance no longer covers the refund: 409 INSUFFICIENT_FUNDS and the whole resolution rolls back', async () => {
    const o = await fundsDisputedOrder();
    const clientBefore = await balance(U.CLIENT.cookie);
    const saved = await balance(U.ARTIST.cookie);
    await setBalance(U.ARTIST.id, 0);
    try {
      const r = await resolve(o.id, { resolutionStatus: 'RESOLVED_REFUND', resolutionNotes: NOTES });
      assert.equal(r.status, 409, r.text);
      assert.equal(r.json.error.code, 'INSUFFICIENT_FUNDS');
      assert.equal((await getOrder(o.id, U.CLIENT.cookie)).json.status, 'DISPUTED');
      const d = await call('GET /api/orders/{id}/dispute', `/api/orders/${o.id}/dispute`, { cookie: U.CLIENT.cookie });
      assert.equal(d.json.items[0].resolutionStatus, 'OPEN');
      assert.equal(await balance(U.CLIENT.cookie), clientBefore);
      assert.deepEqual(await refundRows(o.id), []);
    } finally {
      await setBalance(U.ARTIST.id, saved);
    }
    const ok = await resolve(o.id, { resolutionStatus: 'RESOLVED_REFUND', resolutionNotes: NOTES });
    assert.equal(ok.status, 200, 'once the balance covers it, the same refund goes through');
  });

  it('final asset: paid in full but not COMPLETED (database state) stays hidden from client and admin; the artist still sees it', async () => {
    const o = await disputedOrder('delivered');
    // Not reachable through the API (a COMPLETED order can't be disputed); forced here to prove the gate.
    await db.query('UPDATE commission_orders SET final_paid = TRUE, final_paid_at = NOW() WHERE id = $1', [o.id]);
    for (const key of ['CLIENT', 'ADMIN']) {
      const d = await getDeliv(o.id, U[key].cookie);
      assert.equal(d.status, 200, d.text);
      assert.deepEqual([d.json.unlocked, d.json.finalAssetKey, d.json.finalAssetUrl, d.json.finalFile], [false, null, null, null], key);
      assert.equal((await getDeliv(o.id, U[key].cookie, '?requireUnlocked=true')).status, 403, key);
      assert.equal((await getOrder(o.id, U[key].cookie)).json.deliverable.finalAssetKey, null, key);
    }
    const artist = await getDeliv(o.id, U.ARTIST.cookie);
    assert.match(artist.json.finalAssetKey, /^deliverables\/audit-/);
    const view = await db.query('SELECT unlocked, final_asset_key FROM v_client_order_deliverables WHERE order_id = $1', [o.id]);
    assert.deepEqual(view.rows[0], { unlocked: false, final_asset_key: null }, 'the database view applies the same gate');
  });
});

// ===========================================================================
describe('15. Top-ups paid by card & changing the password', () => {
  const topUp = (cookie, body) => call('POST /api/wallet/top-ups', '/api/wallet/top-ups', {
    cookie,
    body: { amountCents: 1000, paymentReference: `CRAB-DEMO-TOP-${randomRef()}`, ...body },
  });
  const balance = async (cookie) => (await call('GET /api/wallet', '/api/wallet', { cookie })).json.balanceCents;
  const changePassword = (cookie, body) => call('PATCH /api/auth/password', '/api/auth/password', { cookie, body });
  const login = (key, password) => raw('POST', '/api/auth/login', { body: { email: `${U[key].username}@example.com`, password } });

  it('a top-up needs exactly one card: a saved one the caller owns (not expired) or newCard metadata', async () => {
    await register('FUNDER', 'CLIENT');
    const saved = await call('POST /api/payment-methods', '/api/payment-methods', {
      cookie: U.FUNDER.cookie,
      body: { cardType: 'CREDIT', brand: 'MASTERCARD', last4: '4444', expMonth: 10, expYear: new Date().getUTCFullYear() + 2, cardholderName: 'Audit Funder' },
    });
    assert.equal(saved.status, 201, saved.text);

    const thisYear = new Date().getUTCFullYear();
    for (const body of [
      {},
      { newCard: TOP_UP_CARD, savedPaymentMethodId: saved.json.id },
      { newCard: { ...TOP_UP_CARD, expYear: thisYear - 1 } },
      { newCard: { ...TOP_UP_CARD, last4: '4242424242424242' } },
      { card: TOP_UP_CARD },
      { newCard: { ...TOP_UP_CARD, $gt: '' } },
    ]) {
      assert.equal((await topUp(U.FUNDER.cookie, body)).status, 422, JSON.stringify(body));
    }
    assert.equal((await topUp(U.CLIENT.cookie, { savedPaymentMethodId: saved.json.id })).status, 404, "another user's saved card");
    assert.equal(await balance(U.FUNDER.cookie), 0, 'refused top-ups add nothing');

    assert.equal((await topUp(U.FUNDER.cookie, { savedPaymentMethodId: saved.json.id })).status, 201);
    const typed = await topUp(U.FUNDER.cookie, { newCard: TOP_UP_CARD });
    assert.equal(typed.status, 201, typed.text);
    assert.equal(typed.json.wallet.balanceCents, 2000);
    const stored = await db.query('SELECT payment_reference FROM wallet_transactions WHERE user_id = $1', [U.FUNDER.id]);
    assert.equal(stored.rows.some((r) => /4242|4444/.test(r.payment_reference)), false, 'no card digits on the ledger');
  });

  it('PATCH /api/auth/password: 401 signed out or wrong current password; 422 past 72 bytes; 204 keeps the session and swaps the password', async () => {
    await register('PWD', 'CLIENT');
    const next = 'A-fresh-Crab-passphrase-2026';
    assert.equal((await changePassword(undefined, { currentPassword: PASSWORD, newPassword: next })).status, 401);

    const wrong = await changePassword(U.PWD.cookie, { currentPassword: 'Not-the-password-1!', newPassword: next });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.json.error.code, 'INVALID_CURRENT_PASSWORD');
    assert.equal((await call('GET /api/auth/me', '/api/auth/me', { cookie: U.PWD.cookie })).status, 200, 'a wrong guess does not sign the user out');

    const long = await changePassword(U.PWD.cookie, { currentPassword: PASSWORD, newPassword: 'ü'.repeat(37) }); // 37 characters, 74 bytes
    assert.equal(long.status, 422);
    assert.equal(long.json.error.details[0].field, 'newPassword');

    const ok = await changePassword(U.PWD.cookie, { currentPassword: PASSWORD, newPassword: next });
    assert.equal(ok.status, 204, ok.text);
    assert.equal(ok.headers.get('set-cookie'), null, 'the session cookie is left as it is');
    assert.equal((await call('GET /api/auth/me', '/api/auth/me', { cookie: U.PWD.cookie })).status, 200, 'still signed in');

    const { rows } = await db.query('SELECT password_hash FROM users WHERE id = $1', [U.PWD.id]);
    assert.match(rows[0].password_hash, /^\$2[aby]\$(1[2-9]|[2-9][0-9])\$/, 'bcrypt, cost >= 12');
    assert.equal((await login('PWD', next)).status, 200, 'the new password signs in');
    assert.equal((await login('PWD', PASSWORD)).status, 401, 'the old one no longer does');
  });
});
