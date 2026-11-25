/**
 * CrabInk Red-Team Security Audit Test Suite
 *
 * Verifies compliance with CLAUDE.md and docs/openapi.json:
 *   1. OpenAPI contract parity & unauthenticated protection (401/404)
 *   2. BOLA / IDOR denial across orders, updates, deliverables, disputes, tiers, and artist profiles
 *   3. Locked final deliverables before full payment (final_paid = false → null / 403)
 *   4. SQL parameterization & NoSQL `$` operator / prototype-pollution / path-traversal blocking
 *   5. Strict CORS allowlist enforcement, security headers, and HttpOnly/Secure/SameSite=Strict cookies
 *
 * Run with: node --test tests/red-team/security-audit.test.js
 */

import { describe, it, before, after, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';

import pg from 'pg';
import bcrypt from 'bcrypt';

// Test environment must be configured before importing app/auth modules
process.env.SESSION_SECRET = 'crabink-red-team-audit-secret-key-at-least-32-bytes!';
process.env.CORS_ORIGIN = 'https://app.crabink.test';
process.env.DATABASE_URL = 'postgresql://audit:audit@127.0.0.1:5432/crabink_audit';
process.env.NODE_ENV = 'test';

import { createApp, parseAllowedOrigins } from '../../src/app.js';
import { createSessionToken, SESSION_COOKIE_NAME } from '../../src/middleware/auth.js';
import ArtistShowcase, { assertNoMongoOperators } from '../../src/models/mongoose/ArtistShowcase.js';
import authRoutes from '../../src/routes/authRoutes.js';
import artistRoutes from '../../src/routes/artistRoutes.js';
import tierRoutes from '../../src/routes/tierRoutes.js';
import orderRoutes from '../../src/routes/orderRoutes.js';

// ---------------------------------------------------------------------------
// Deterministic UUID fixtures
// ---------------------------------------------------------------------------
const IDS = {
  aliceClient: '11111111-1111-4111-8111-111111111111',
  bobArtist: '22222222-2222-4222-8222-222222222222',
  malloryAttacker: '33333333-3333-4333-8333-333333333333',
  bobTier: '44444444-4444-4444-8444-444444444444',
  order1: '55555555-5555-4555-8555-555555555555',
  deliverable1: '66666666-6666-4666-8666-666666666666',
  update1: '77777777-7777-4777-8777-777777777777',
  dispute1: '88888888-8888-4888-8888-888888888888',
  missingUuid: '99999999-9999-4999-8999-999999999999',
};

const SECRET_FINAL_ASSET_KEY = 'deliverables/55555555/unwatermarked-master-4k.png';
const SECRET_FINAL_SHA256 = 'a'.repeat(64);
const ALLOWED_ORIGIN = 'https://app.crabink.test';

// ---------------------------------------------------------------------------
// In-memory stateful PostgreSQL double (intercepts pg.Pool only; all Express
// middleware, auth, BOLA, controllers, and services execute live).
// ---------------------------------------------------------------------------
const recordedQueries = [];
let dbState;
let alicePasswordHash;

function resetDbState() {
  const now = new Date('2026-11-24T12:00:00.000Z');
  dbState = {
    users: new Map([
      [
        IDS.aliceClient,
        {
          id: IDS.aliceClient,
          email: 'alice@crabink.test',
          username: 'alice_client',
          display_name: 'Alice Client',
          password_hash: alicePasswordHash,
          role: 'CLIENT',
          is_active: true,
          created_at: now,
          updated_at: now,
        },
      ],
      [
        IDS.bobArtist,
        {
          id: IDS.bobArtist,
          email: 'bob@crabink.test',
          username: 'bob_artist',
          display_name: 'Bob Artist',
          password_hash: alicePasswordHash,
          role: 'ARTIST',
          is_active: true,
          created_at: now,
          updated_at: now,
        },
      ],
      [
        IDS.malloryAttacker,
        {
          id: IDS.malloryAttacker,
          email: 'mallory@crabink.test',
          username: 'mallory_user',
          display_name: 'Mallory Attacker',
          password_hash: alicePasswordHash,
          role: 'BOTH',
          is_active: true,
          created_at: now,
          updated_at: now,
        },
      ],
    ]),
    artistProfiles: new Map([
      [
        IDS.bobArtist,
        {
          user_id: IDS.bobArtist,
          bio: 'Ink and watercolor illustrator',
          accepting_commissions: true,
          default_update_days: 5,
          grace_period_days: 3,
          completed_orders_count: 4,
          portfolio_doc_id: null,
          created_at: now,
          updated_at: now,
        },
      ],
    ]),
    tiers: new Map([
      [
        IDS.bobTier,
        {
          id: IDS.bobTier,
          artist_id: IDS.bobArtist,
          title: 'Full-Body Watercolor',
          description: 'Detailed watercolor character portrait',
          medium_summary: 'Watercolor & ink',
          base_price_cents: 12000,
          estimated_turnaround_days: 14,
          update_interval_days: 5,
          max_revisions: 2,
          is_active: true,
          created_at: now,
          updated_at: now,
        },
      ],
    ]),
    orders: new Map([
      [
        IDS.order1,
        {
          id: IDS.order1,
          client_id: IDS.aliceClient,
          artist_id: IDS.bobArtist,
          tier_id: IDS.bobTier,
          brief_summary: 'A fierce ocean dragon painted in indigo watercolor.',
          agreed_price_cents: 12000,
          deposit_amount_cents: 6000,
          final_amount_cents: 6000,
          estimated_turnaround_days: 14,
          update_interval_days: 5,
          max_revisions_allowed: 2,
          status: 'AWAITING_FINAL_PAYMENT',
          deposit_paid: true,
          deposit_paid_at: now,
          final_paid: false,
          final_paid_at: null,
          sketch_approved: true,
          sketch_approved_at: now,
          revisions_used: 0,
          next_update_due_at: null,
          target_completion_at: new Date('2026-12-08T12:00:00.000Z'),
          created_at: now,
          updated_at: now,
        },
      ],
    ]),
    deliverables: new Map([
      [
        IDS.order1,
        {
          id: IDS.deliverable1,
          order_id: IDS.order1,
          uploaded_by_artist_id: IDS.bobArtist,
          watermark_preview_url: 'https://cdn.crabink.test/previews/order1-watermarked.jpg',
          final_asset_key: SECRET_FINAL_ASSET_KEY,
          final_file_sha256: SECRET_FINAL_SHA256,
          released_at: null,
          created_at: now,
          updated_at: now,
        },
      ],
    ]),
    updates: [
      {
        id: IDS.update1,
        order_id: IDS.order1,
        author_id: IDS.bobArtist,
        update_type: 'SKETCH',
        notes: 'Initial composition rough sketch.',
        preview_asset_url: 'https://cdn.crabink.test/wip/sketch-1.jpg',
        created_at: now,
      },
    ],
    disputes: [],
  };
}

async function handleMockQuery(queryConfig) {
  const text = typeof queryConfig === 'string' ? queryConfig : queryConfig.text;
  const values = typeof queryConfig === 'string' ? [] : (queryConfig.values ?? []);
  const normalized = text.replace(/\s+/g, ' ').trim();

  if (!/^(BEGIN|COMMIT|ROLLBACK|SELECT 1)/i.test(normalized)) {
    recordedQueries.push({ text: normalized, values });
  }

  if (/^(BEGIN|COMMIT|ROLLBACK)/i.test(normalized)) {
    return { rows: [], rowCount: 0 };
  }

  // Users lookup by id (auth.js loadUser)
  if (/^SELECT id, email, username, display_name, role, is_active.*FROM users WHERE id = \$1$/i.test(normalized)) {
    const user = dbState.users.get(values[0]);
    return { rows: user ? [user] : [], rowCount: user ? 1 : 0 };
  }

  // Users lookup by email (authService.loginUser)
  if (/^SELECT id, email, username, display_name, password_hash, role, is_active.*FROM users WHERE email = \$1$/i.test(normalized)) {
    const user = [...dbState.users.values()].find((u) => u.email === values[0]);
    return { rows: user ? [user] : [], rowCount: user ? 1 : 0 };
  }

  // Insert user (authService.registerUser)
  if (/^INSERT INTO users \(email, username, display_name, password_hash, role\)/i.test(normalized)) {
    const [email, username, display_name, password_hash, role] = values;
    const dup = [...dbState.users.values()].find(
      (u) => u.email === email || u.username.toLowerCase() === username.toLowerCase(),
    );
    if (dup) {
      const err = new Error('duplicate key value violates unique constraint');
      err.code = '23505';
      err.severity = 'ERROR';
      throw err;
    }
    const now = new Date();
    const created = {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      email,
      username,
      display_name,
      password_hash,
      role,
      is_active: true,
      created_at: now,
      updated_at: now,
    };
    dbState.users.set(created.id, created);
    return { rows: [created], rowCount: 1 };
  }

  // Commission tier lookup (bola.js requireTierOwner)
  if (/^SELECT id, artist_id, is_active FROM commission_tiers WHERE id = \$1$/i.test(normalized)) {
    const tier = dbState.tiers.get(values[0]);
    return { rows: tier ? [tier] : [], rowCount: tier ? 1 : 0 };
  }

  // List tiers / List artists (SQL injection parameterization tests)
  if (/^WITH matches AS \( SELECT ct\.id/i.test(normalized) || /^WITH matches AS \( SELECT ap\.user_id/i.test(normalized)) {
    return { rows: [{ total_items: 0, items: [] }], rowCount: 1 };
  }

  // Order access lookup (bola.js loadOrderForParticipant)
  if (/^SELECT id, client_id, artist_id, tier_id, status, deposit_paid, final_paid, sketch_approved FROM commission_orders WHERE id = \$1/i.test(normalized)) {
    const order = dbState.orders.get(values[0]);
    return { rows: order ? [{ ...order }] : [], rowCount: order ? 1 : 0 };
  }

  // Full order lookup (orderService.getOrderById)
  if (/^SELECT id, client_id, artist_id, tier_id, brief_summary,.*FROM commission_orders WHERE id = \$1$/i.test(normalized)) {
    const order = dbState.orders.get(values[0]);
    return { rows: order ? [{ ...order }] : [], rowCount: order ? 1 : 0 };
  }

  // Order stats lookup (orderService.getOrderById)
  if (/^SELECT \(SELECT COUNT\(\*\)::int FROM order_updates WHERE order_id = \$1\)/i.test(normalized)) {
    const orderId = values[0];
    const updatesCount = dbState.updates.filter((u) => u.order_id === orderId).length;
    const hasActive = dbState.disputes.some(
      (d) => d.order_id === orderId && ['OPEN', 'UNDER_REVIEW'].includes(d.resolution_status),
    );
    return { rows: [{ updates_count: updatesCount, has_active_dispute: hasActive }], rowCount: 1 };
  }

  // View v_client_order_deliverables (enforces DB-level NULL gating until final_paid = TRUE)
  if (/FROM v_client_order_deliverables WHERE order_id = \$1$/i.test(normalized)) {
    const order = dbState.orders.get(values[0]);
    const d = dbState.deliverables.get(values[0]);
    if (!order || !d) return { rows: [], rowCount: 0 };
    return {
      rows: [
        {
          id: d.id,
          order_id: d.order_id,
          uploaded_by_artist_id: d.uploaded_by_artist_id,
          watermark_preview_url: d.watermark_preview_url,
          unlocked: order.final_paid,
          final_paid: order.final_paid,
          final_asset_key: order.final_paid ? d.final_asset_key : null,
          final_file_sha256: order.final_paid ? d.final_file_sha256 : null,
          released_at: d.released_at,
          created_at: d.created_at,
          updated_at: d.updated_at,
        },
      ],
      rowCount: 1,
    };
  }

  // Raw order_deliverables lookup (artist view or FOR UPDATE check)
  if (/FROM order_deliverables d JOIN commission_orders o ON o\.id = d\.order_id WHERE d\.order_id = \$1$/i.test(normalized)) {
    const order = dbState.orders.get(values[0]);
    const d = dbState.deliverables.get(values[0]);
    if (!order || !d) return { rows: [], rowCount: 0 };
    return { rows: [{ ...d, final_paid: order.final_paid }], rowCount: 1 };
  }

  if (/^SELECT id FROM order_deliverables WHERE order_id = \$1/i.test(normalized)) {
    const d = dbState.deliverables.get(values[0]);
    return { rows: d ? [{ id: d.id }] : [], rowCount: d ? 1 : 0 };
  }

  if (/^SELECT id, order_id, uploaded_by_artist_id, watermark_preview_url.*FROM order_deliverables WHERE order_id = \$1$/i.test(normalized)) {
    const d = dbState.deliverables.get(values[0]);
    return { rows: d ? [{ ...d }] : [], rowCount: d ? 1 : 0 };
  }

  // Pay-final order update
  if (/^UPDATE commission_orders SET final_paid = TRUE/i.test(normalized)) {
    const [orderId, clientId] = values;
    const order = dbState.orders.get(orderId);
    if (!order || order.client_id !== clientId) return { rows: [], rowCount: 0 };
    order.final_paid = true;
    order.final_paid_at = new Date();
    order.status = 'COMPLETED';
    order.next_update_due_at = null;
    order.updated_at = new Date();
    return { rows: [{ ...order }], rowCount: 1 };
  }

  // Release deliverable timestamp
  if (/^UPDATE order_deliverables SET released_at = NOW\(\) WHERE order_id = \$1/i.test(normalized)) {
    const d = dbState.deliverables.get(values[0]);
    if (!d) return { rows: [], rowCount: 0 };
    d.released_at = new Date();
    d.updated_at = new Date();
    return { rows: [{ ...d }], rowCount: 1 };
  }

  // Increment completed_orders_count
  if (/^UPDATE artist_profiles SET completed_orders_count = completed_orders_count \+ 1/i.test(normalized)) {
    const ap = dbState.artistProfiles.get(values[0]);
    if (ap) ap.completed_orders_count += 1;
    return { rows: [], rowCount: ap ? 1 : 0 };
  }

  // Order updates list
  if (/^WITH matches AS \( SELECT id, order_id, author_id, update_type/i.test(normalized)) {
    const [orderId, updateType] = values;
    const filtered = dbState.updates.filter(
      (u) => u.order_id === orderId && (!updateType || u.update_type === updateType),
    );
    return { rows: [{ total_items: filtered.length, items: filtered }], rowCount: 1 };
  }

  // Disputes list
  if (/^SELECT id, order_id, opened_by_user_id, reason_code.*FROM disputes WHERE order_id = \$1/i.test(normalized)) {
    const items = dbState.disputes.filter((d) => d.order_id === values[0]);
    return { rows: items, rowCount: items.length };
  }

  throw new Error(`Unexpected SQL in red-team mock: ${normalized}`);
}

// ---------------------------------------------------------------------------
// In-memory HTTP dispatcher against the real Express app (no TCP port binding)
// ---------------------------------------------------------------------------
class MockSocket extends EventEmitter {
  constructor() {
    super();
    this.remoteAddress = '127.0.0.1';
    this.encrypted = false;
    this.readable = true;
    this.writable = true;
    this._writableState = { corked: 0 };
    this.chunks = [];
  }
  resume() {}
  pause() {}
  cork() {
    this._writableState.corked += 1;
  }
  uncork() {
    if (this._writableState.corked > 0) this._writableState.corked -= 1;
  }
  write(chunk, encoding, cb) {
    this.chunks.push(
      Buffer.isBuffer(chunk)
        ? chunk
        : Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf8'),
    );
    if (typeof encoding === 'function') encoding();
    else if (typeof cb === 'function') cb();
    return true;
  }
  end(chunk, encoding, cb) {
    if (chunk) this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    if (typeof encoding === 'function') encoding();
    else if (typeof cb === 'function') cb();
  }
  destroy() {}
}

function makeCookieHeader(userId) {
  const { token } = createSessionToken(userId);
  return `${SESSION_COOKIE_NAME}=${token}`;
}

function sendRequest(app, { method, url, body, rawBody, headers = {} }) {
  return new Promise((resolve, reject) => {
    const payload =
      rawBody !== undefined
        ? Buffer.from(rawBody, 'utf8')
        : body !== undefined
          ? Buffer.from(JSON.stringify(body), 'utf8')
          : Buffer.alloc(0);

    const socket = new MockSocket();
    const req = new http.IncomingMessage(socket);
    req.method = method;
    req.url = url;
    req.httpVersion = '1.1';
    req.httpVersionMajor = 1;
    req.httpVersionMinor = 1;

    const normalizedHeaders = {};
    for (const [k, v] of Object.entries(headers)) {
      normalizedHeaders[k.toLowerCase()] = v;
    }
    req.headers = {
      host: 'localhost:3000',
      ...(payload.length > 0 && !normalizedHeaders['content-type']
        ? { 'content-type': 'application/json' }
        : {}),
      ...(payload.length > 0 ? { 'content-length': String(payload.length) } : {}),
      ...normalizedHeaders,
    };

    let pushed = false;
    req._read = () => {
      if (pushed) return;
      pushed = true;
      if (payload.length > 0) req.push(payload);
      req.push(null);
    };

    const res = new http.ServerResponse(req);
    res.assignSocket(socket);
    res.on('finish', () => {
      const raw = Buffer.concat(socket.chunks).toString('utf8');
      const sep = raw.indexOf('\r\n\r\n');
      const bodyStr = sep >= 0 ? raw.slice(sep + 4) : '';
      let json = null;
      if (bodyStr.trim()) {
        try {
          json = JSON.parse(bodyStr);
        } catch {
          json = bodyStr;
        }
      }
      resolve({
        status: res.statusCode,
        headers: res.getHeaders(),
        bodyText: bodyStr,
        json,
      });
    });

    app.handle(req, res, reject);
  });
}

// ---------------------------------------------------------------------------
// Global setup / teardown
// ---------------------------------------------------------------------------
let app;
let queryMock;
let connectMock;
let showcaseFindMock;

before(async () => {
  // Pre-hash using the same SHA-256 base64 prehash + bcrypt cost 12 used by authService
  const { hashPassword } = await import('../../src/services/authService.js');
  alicePasswordHash = await hashPassword('CorrectHorseBatteryStaple123!');

  queryMock = mock.method(pg.Pool.prototype, 'query', handleMockQuery);
  connectMock = mock.method(pg.Pool.prototype, 'connect', async () => ({
    query: handleMockQuery,
    release() {},
  }));
  // Prevent live MongoDB socket calls during artist search injection tests
  showcaseFindMock = mock.method(ArtistShowcase, 'find', () => ({
    limit() {
      return this;
    },
    lean: async () => [],
  }));

  resetDbState();
  app = createApp({ allowedOrigins: new Set([ALLOWED_ORIGIN]) });
});

beforeEach(() => {
  resetDbState();
  recordedQueries.length = 0;
});

after(() => {
  queryMock?.mock.restore();
  connectMock?.mock.restore();
  showcaseFindMock?.mock.restore();
});

// ===========================================================================
// 1. OpenAPI Contract Parity & Route Protection Audit
// ===========================================================================
describe('1. OpenAPI Contract Parity & Surface Audit', () => {
  it('matches all 24 operations in docs/openapi.json 1:1 with zero undeclared routes', () => {
    const spec = JSON.parse(fs.readFileSync(path.resolve('docs/openapi.json'), 'utf8'));

    const collect = (router, prefix) => {
      const out = [];
      for (const layer of router.stack) {
        if (!layer.route) continue;
        const suffix = layer.route.path === '/' ? '' : layer.route.path;
        for (const [m, enabled] of Object.entries(layer.route.methods)) {
          if (enabled) out.push(`${m.toUpperCase()} ${prefix}${suffix}`);
        }
      }
      return out;
    };

    const mounted = new Set([
      ...collect(authRoutes, '/api/auth'),
      ...collect(artistRoutes, '/api/artists'),
      ...collect(tierRoutes, '/api/tiers'),
      ...collect(orderRoutes, '/api/orders'),
    ]);

    const declared = new Set();
    for (const [oasPath, item] of Object.entries(spec.paths)) {
      const expressPath = oasPath.replace(/\{([^}]+)\}/g, ':$1');
      for (const m of ['get', 'post', 'put', 'patch', 'delete']) {
        if (item[m]) declared.add(`${m.toUpperCase()} ${expressPath}`);
      }
    }

    assert.deepEqual([...mounted].sort(), [...declared].sort());
  });

  it('returns 404 NOT_FOUND for undeclared routes (e.g. /health)', async () => {
    const res = await sendRequest(app, { method: 'GET', url: '/health' });
    assert.equal(res.status, 404);
    assert.equal(res.json.error.code, 'NOT_FOUND');
  });

  it('rejects unauthenticated access on protected & order-scoped routes with 401', async () => {
    const targets = [
      ['GET', '/api/auth/me'],
      ['POST', '/api/auth/logout'],
      ['GET', '/api/orders'],
      ['GET', `/api/orders/${IDS.order1}`],
      ['PATCH', `/api/orders/${IDS.order1}`],
      ['POST', `/api/orders/${IDS.order1}/pay-deposit`],
      ['GET', `/api/orders/${IDS.order1}/updates`],
      ['POST', `/api/orders/${IDS.order1}/updates`],
      ['GET', `/api/orders/${IDS.order1}/deliverable`],
      ['POST', `/api/orders/${IDS.order1}/deliverable`],
      ['POST', `/api/orders/${IDS.order1}/pay-final`],
      ['GET', `/api/orders/${IDS.order1}/dispute`],
      ['POST', `/api/orders/${IDS.order1}/dispute`],
    ];

    for (const [method, url] of targets) {
      const res = await sendRequest(app, { method, url, body: method === 'GET' ? undefined : {} });
      assert.equal(res.status, 401, `Expected 401 for unauthenticated ${method} ${url}`);
      assert.equal(res.json.error.code, 'UNAUTHORIZED');
    }
  });
});

// ===========================================================================
// 2. BOLA / IDOR Cross-User Denial
// ===========================================================================
describe('2. BOLA / IDOR Cross-User Access & Modification Denial', () => {
  it('denies unrelated third-party user (Mallory) with 403 on ALL order, update, deliverable, payment, and dispute endpoints', async () => {
    const malloryCookie = makeCookieHeader(IDS.malloryAttacker);
    const probes = [
      { method: 'GET', url: `/api/orders/${IDS.order1}` },
      { method: 'PATCH', url: `/api/orders/${IDS.order1}`, body: { action: 'APPROVE_SKETCH' } },
      { method: 'PATCH', url: `/api/orders/${IDS.order1}`, body: { action: 'CANCEL' } },
      { method: 'POST', url: `/api/orders/${IDS.order1}/pay-deposit`, body: { paymentReference: 'pay_evil_1' } },
      { method: 'GET', url: `/api/orders/${IDS.order1}/updates` },
      { method: 'POST', url: `/api/orders/${IDS.order1}/updates`, body: { updateType: 'SKETCH', notes: 'Hijack' } },
      { method: 'GET', url: `/api/orders/${IDS.order1}/deliverable` },
      {
        method: 'POST',
        url: `/api/orders/${IDS.order1}/deliverable`,
        body: { watermarkPreviewUrl: 'https://evil.test/w.jpg', finalAssetKey: 'evil/key.png' },
      },
      { method: 'POST', url: `/api/orders/${IDS.order1}/pay-final`, body: { paymentReference: 'pay_evil_2' } },
      { method: 'GET', url: `/api/orders/${IDS.order1}/dispute` },
      {
        method: 'POST',
        url: `/api/orders/${IDS.order1}/dispute`,
        body: { reasonCode: 'OTHER', details: 'Third party trying to freeze order.' },
      },
    ];

    for (const probe of probes) {
      const res = await sendRequest(app, {
        ...probe,
        headers: { cookie: malloryCookie },
      });
      assert.equal(res.status, 403, `BOLA bypass on ${probe.method} ${probe.url}: got ${res.status}`);
      assert.equal(res.json.error.code, 'FORBIDDEN');
      assert.ok(
        !res.bodyText.includes(SECRET_FINAL_ASSET_KEY),
        `Leaked final_asset_key on ${probe.method} ${probe.url}`,
      );
    }
  });

  it('enforces cross-role participant boundaries between order client and artist (403)', async () => {
    const aliceCookie = makeCookieHeader(IDS.aliceClient);
    const bobCookie = makeCookieHeader(IDS.bobArtist);

    // Artist cannot pay deposit, pay final, approve sketch, or post client REVISION_NOTE
    const artistDisallowed = [
      { method: 'POST', url: `/api/orders/${IDS.order1}/pay-deposit`, body: { paymentReference: 'pay_1234' } },
      { method: 'POST', url: `/api/orders/${IDS.order1}/pay-final`, body: { paymentReference: 'pay_5678' } },
      { method: 'PATCH', url: `/api/orders/${IDS.order1}`, body: { action: 'APPROVE_SKETCH' } },
      {
        method: 'POST',
        url: `/api/orders/${IDS.order1}/updates`,
        body: { updateType: 'REVISION_NOTE', notes: 'Artist spoofing revision note' },
      },
    ];
    for (const probe of artistDisallowed) {
      const res = await sendRequest(app, { ...probe, headers: { cookie: bobCookie } });
      assert.equal(res.status, 403, `Expected 403 for artist on ${probe.method} ${probe.url}`);
    }

    // Client cannot upload deliverable or post artist SKETCH/WIP updates
    const clientDisallowed = [
      {
        method: 'POST',
        url: `/api/orders/${IDS.order1}/deliverable`,
        body: { watermarkPreviewUrl: 'https://cdn.crabink.test/w.jpg', finalAssetKey: 'deliverables/x.png' },
      },
      {
        method: 'POST',
        url: `/api/orders/${IDS.order1}/updates`,
        body: { updateType: 'WIP_PROGRESS', notes: 'Client spoofing artist WIP' },
      },
    ];
    for (const probe of clientDisallowed) {
      const res = await sendRequest(app, { ...probe, headers: { cookie: aliceCookie } });
      assert.equal(res.status, 403, `Expected 403 for client on ${probe.method} ${probe.url}`);
    }
  });

  it('denies cross-user modification of artist profiles, commission tiers, and inactive tier listing (403)', async () => {
    const malloryCookie = makeCookieHeader(IDS.malloryAttacker);

    const patchArtist = await sendRequest(app, {
      method: 'PATCH',
      url: `/api/artists/${IDS.bobArtist}`,
      headers: { cookie: malloryCookie },
      body: { bio: 'Defaced bio' },
    });
    assert.equal(patchArtist.status, 403);

    const patchTier = await sendRequest(app, {
      method: 'PATCH',
      url: `/api/tiers/${IDS.bobTier}`,
      headers: { cookie: malloryCookie },
      body: { basePriceCents: 100 },
    });
    assert.equal(patchTier.status, 403);

    const inactiveTiers = await sendRequest(app, {
      method: 'GET',
      url: `/api/artists/${IDS.bobArtist}/tiers?includeInactive=true`,
      headers: { cookie: malloryCookie },
    });
    assert.equal(inactiveTiers.status, 403);
  });

  it('rejects spoofed acting-user / ownership IDs in request bodies with 422', async () => {
    const aliceCookie = makeCookieHeader(IDS.aliceClient);
    const spoofFields = [
      { clientId: IDS.malloryAttacker },
      { client_id: IDS.malloryAttacker },
      { artistId: IDS.bobArtist },
      { artist_id: IDS.bobArtist },
      { authorId: IDS.bobArtist },
      { openedByUserId: IDS.bobArtist },
    ];

    for (const spoof of spoofFields) {
      const res = await sendRequest(app, {
        method: 'POST',
        url: '/api/orders',
        headers: { cookie: aliceCookie },
        body: {
          tierId: IDS.bobTier,
          briefSummary: 'Attempting to spoof acting user id in payload.',
          ...spoof,
        },
      });
      assert.equal(res.status, 422, `Expected 422 when spoofing ${Object.keys(spoof)[0]}`);
      assert.equal(res.json.error.code, 'VALIDATION_ERROR');
    }
  });
});

// ===========================================================================
// 3. Locked Final Deliverables Before Full Payment
// ===========================================================================
describe('3. Final Deliverable Payment Gating', () => {
  it('redacts finalAssetKey and finalFileSha256 for clients until final_paid = true, and blocks requireUnlocked=true with 403', async () => {
    const aliceCookie = makeCookieHeader(IDS.aliceClient);

    // 1. Order detail hides finalAssetKey before final payment
    const orderDetail = await sendRequest(app, {
      method: 'GET',
      url: `/api/orders/${IDS.order1}`,
      headers: { cookie: aliceCookie },
    });
    assert.equal(orderDetail.status, 200);
    assert.equal(orderDetail.json.finalPaid, false);
    assert.equal(orderDetail.json.deliverable.unlocked, false);
    assert.equal(orderDetail.json.deliverable.finalAssetKey, null);
    assert.equal(orderDetail.json.deliverable.finalFileSha256, null);
    assert.ok(orderDetail.json.deliverable.watermarkPreviewUrl.startsWith('https://'));
    assert.ok(!orderDetail.bodyText.includes(SECRET_FINAL_ASSET_KEY));

    // 2. Deliverable endpoint hides finalAssetKey before final payment
    const lockedRes = await sendRequest(app, {
      method: 'GET',
      url: `/api/orders/${IDS.order1}/deliverable`,
      headers: { cookie: aliceCookie },
    });
    assert.equal(lockedRes.status, 200);
    assert.equal(lockedRes.json.unlocked, false);
    assert.equal(lockedRes.json.finalAssetKey, null);
    assert.equal(lockedRes.json.finalFileSha256, null);
    assert.ok(!lockedRes.bodyText.includes(SECRET_FINAL_ASSET_KEY));

    // 3. Requesting unlocked asset before payment → 403 Forbidden
    const requireUnlockedRes = await sendRequest(app, {
      method: 'GET',
      url: `/api/orders/${IDS.order1}/deliverable?requireUnlocked=true`,
      headers: { cookie: aliceCookie },
    });
    assert.equal(requireUnlockedRes.status, 403);
    assert.equal(requireUnlockedRes.json.error.code, 'FORBIDDEN');
    assert.ok(!requireUnlockedRes.bodyText.includes(SECRET_FINAL_ASSET_KEY));

    // 4. Paying final balance atomically completes order and unlocks finalAssetKey
    const payFinalRes = await sendRequest(app, {
      method: 'POST',
      url: `/api/orders/${IDS.order1}/pay-final`,
      headers: { cookie: aliceCookie },
      body: { paymentReference: 'pi_final_987654321' },
    });
    assert.equal(payFinalRes.status, 200);
    assert.equal(payFinalRes.json.order.status, 'COMPLETED');
    assert.equal(payFinalRes.json.order.finalPaid, true);
    assert.equal(payFinalRes.json.deliverable.unlocked, true);
    assert.equal(payFinalRes.json.deliverable.finalAssetKey, SECRET_FINAL_ASSET_KEY);
    assert.equal(payFinalRes.json.deliverable.finalFileSha256, SECRET_FINAL_SHA256);

    // 5. After final payment, requireUnlocked=true succeeds with finalAssetKey
    const unlockedRes = await sendRequest(app, {
      method: 'GET',
      url: `/api/orders/${IDS.order1}/deliverable?requireUnlocked=true`,
      headers: { cookie: aliceCookie },
    });
    assert.equal(unlockedRes.status, 200);
    assert.equal(unlockedRes.json.unlocked, true);
    assert.equal(unlockedRes.json.finalAssetKey, SECRET_FINAL_ASSET_KEY);

    // 6. Double final payment attempt rejected with 409 CONFLICT
    const replayPayFinal = await sendRequest(app, {
      method: 'POST',
      url: `/api/orders/${IDS.order1}/pay-final`,
      headers: { cookie: aliceCookie },
      body: { paymentReference: 'pi_final_987654321' },
    });
    assert.equal(replayPayFinal.status, 409);
    assert.equal(replayPayFinal.json.error.code, 'CONFLICT');
  });
});

// ===========================================================================
// 4. SQL Injection, NoSQL `$` Operator Injection & Path Traversal Defenses
// ===========================================================================
describe('4. Injection & Input Sanitization Defenses', () => {
  it('verifies zero dynamic SQL string interpolation across all src/**/*.js files', () => {
    const walk = (dir) => {
      const files = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) files.push(...walk(full));
        else if (entry.name.endsWith('.js')) files.push(full);
      }
      return files;
    };

    const sqlInterpPattern = /\bquery\s*\(\s*`[^`]*\$\{/;
    for (const file of walk(path.resolve('src'))) {
      const content = fs.readFileSync(file, 'utf8');
      assert.equal(
        sqlInterpPattern.test(content),
        false,
        `Detected template interpolation directly inside query() in ${file}`,
      );
    }
  });

  it('binds SQL injection payloads strictly as query parameters ($1..$n), never interpolating into SQL text', async () => {
    const sqliPayload = "watercolor' OR '1'='1; DROP TABLE commission_orders; --";
    const res = await sendRequest(app, {
      method: 'GET',
      url: `/api/tiers?q=${encodeURIComponent(sqliPayload)}`,
    });
    assert.equal(res.status, 200);
    assert.ok(recordedQueries.length > 0);
    for (const q of recordedQueries) {
      assert.ok(!q.text.includes('DROP TABLE'), 'SQL injection payload appeared in SQL text!');
      assert.ok(!q.text.includes("'1'='1"), 'SQL injection payload appeared in SQL text!');
    }
    assert.ok(
      recordedQueries.some((q) => q.values.includes(sqliPayload)),
      'Expected payload to be passed strictly as a bound parameter',
    );
  });

  it('blocks malformed UUID SQLi probes at validation layer (422) before hitting PostgreSQL', async () => {
    const res = await sendRequest(app, {
      method: 'GET',
      url: `/api/artists/${encodeURIComponent(`${IDS.bobArtist}' OR 1=1--`)}`,
    });
    assert.equal(res.status, 422);
    assert.equal(res.json.error.code, 'VALIDATION_ERROR');
    assert.equal(recordedQueries.length, 0);
  });

  it('rejects NoSQL `$` operators, query bracket smuggling, dotted keys, and prototype-pollution keys with 422', async () => {
    const payloads = [
      // Body operator injection
      {
        method: 'POST',
        url: '/api/auth/login',
        body: { email: { $ne: null }, password: { $gt: '' } },
      },
      // Nested showcase operator injection
      {
        method: 'PATCH',
        url: `/api/artists/${IDS.bobArtist}`,
        headers: { cookie: makeCookieHeader(IDS.bobArtist) },
        body: { showcase: { mediums: { $where: '1==1' } } },
      },
      // Query bracket operator smuggling
      {
        method: 'GET',
        url: '/api/artists?medium[$ne]=watercolor',
      },
      // Query `$`-prefixed key
      {
        method: 'GET',
        url: '/api/artists?$where=sleep(5000)',
      },
      // Dotted key injection
      {
        method: 'PATCH',
        url: `/api/artists/${IDS.bobArtist}`,
        headers: { cookie: makeCookieHeader(IDS.bobArtist) },
        body: { showcase: { 'styleNotes.summary': 'overwrite' } },
      },
      // Prototype pollution via raw JSON
      {
        method: 'POST',
        url: '/api/auth/login',
        rawBody: '{"__proto__":{"role":"ADMIN"},"email":"alice@crabink.test","password":"x"}',
      },
    ];

    for (const p of payloads) {
      const res = await sendRequest(app, p);
      assert.equal(res.status, 422, `Expected 422 for NoSQL/proto payload on ${p.method} ${p.url}`);
      assert.equal(res.json.error.code, 'VALIDATION_ERROR');
    }

    // Direct model guard & strict schema stripping of payment flags
    assert.throws(
      () => assertNoMongoOperators({ tags: { $regex: '.*' } }),
      (err) => err.code === 'MONGO_OPERATOR_INJECTION' && err.statusCode === 422,
    );
    const doc = new ArtistShowcase({
      postgresUserId: IDS.bobArtist,
      mediums: ['Ink'],
      final_paid: true,
      deposit_paid: true,
      status: 'COMPLETED',
    });
    const plain = doc.toObject();
    assert.equal('final_paid' in plain, false);
    assert.equal('deposit_paid' in plain, false);
    assert.equal('status' in plain, false);
  });

  it('rejects path-traversal finalAssetKey on deliverable submission with 422', async () => {
    const res = await sendRequest(app, {
      method: 'POST',
      url: `/api/orders/${IDS.order1}/deliverable`,
      headers: { cookie: makeCookieHeader(IDS.bobArtist) },
      body: {
        watermarkPreviewUrl: 'https://cdn.crabink.test/previews/safe.jpg',
        finalAssetKey: '../../secrets/private.key',
      },
    });
    assert.equal(res.status, 422);
    assert.equal(res.json.error.code, 'VALIDATION_ERROR');
  });
});

// ===========================================================================
// 5. CORS Enforcement, Security Headers & Cookie Flags
// ===========================================================================
describe('5. CORS Allowlist, Security Headers & Auth Cookie Enforcement', () => {
  it('refuses wildcards, null, malformed origins, and http in production in parseAllowedOrigins', () => {
    assert.throws(() => parseAllowedOrigins('*'));
    assert.throws(() => parseAllowedOrigins('https://*.crabink.test'));
    assert.throws(() => parseAllowedOrigins('null'));
    assert.throws(() => parseAllowedOrigins('https://app.crabink.test/subpath'));
    assert.throws(() => parseAllowedOrigins(''));

    const prevEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = 'production';
      assert.throws(() => parseAllowedOrigins('http://app.crabink.test'));
      assert.doesNotThrow(() => parseAllowedOrigins('https://app.crabink.test'));
    } finally {
      process.env.NODE_ENV = prevEnv;
    }
  });

  it('allows only allowlisted origins with credentials, never reflects arbitrary origins, and blocks unsafe cross-origin requests with 403', async () => {
    // Allowlisted origin on GET → exact origin + credentials
    const okGet = await sendRequest(app, {
      method: 'GET',
      url: '/api/tiers',
      headers: { origin: ALLOWED_ORIGIN },
    });
    assert.equal(okGet.status, 200);
    assert.equal(okGet.headers['access-control-allow-origin'], ALLOWED_ORIGIN);
    assert.equal(okGet.headers['access-control-allow-credentials'], 'true');

    // Disallowed origins on GET / OPTIONS → NO ACAO header (never `*`, never reflected)
    for (const evilOrigin of ['https://evil.example', 'null', `${ALLOWED_ORIGIN}.evil.com`]) {
      const badGet = await sendRequest(app, {
        method: 'GET',
        url: '/api/tiers',
        headers: { origin: evilOrigin },
      });
      assert.equal(badGet.headers['access-control-allow-origin'], undefined);

      const badPreflight = await sendRequest(app, {
        method: 'OPTIONS',
        url: '/api/orders',
        headers: {
          origin: evilOrigin,
          'access-control-request-method': 'POST',
        },
      });
      assert.equal(badPreflight.headers['access-control-allow-origin'], undefined);

      // State-changing POST with disallowed Origin → 403 FORBIDDEN
      const badPost = await sendRequest(app, {
        method: 'POST',
        url: '/api/auth/login',
        headers: { origin: evilOrigin },
        body: { email: 'alice@crabink.test', password: 'CorrectHorseBatteryStaple123!' },
      });
      assert.equal(badPost.status, 403);
      assert.equal(badPost.json.error.code, 'FORBIDDEN');
    }
  });

  it('sets hardened security headers and issues HttpOnly; Secure; SameSite=Strict session cookies', async () => {
    const loginRes = await sendRequest(app, {
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: ALLOWED_ORIGIN },
      body: {
        email: 'alice@crabink.test',
        password: 'CorrectHorseBatteryStaple123!',
      },
    });
    assert.equal(loginRes.status, 200);
    assert.equal(loginRes.json.user.email, 'alice@crabink.test');
    assert.equal('password_hash' in loginRes.json.user, false);

    // Security headers
    assert.equal(loginRes.headers['x-powered-by'], undefined);
    assert.equal(loginRes.headers['cache-control'], 'no-store');
    assert.equal(loginRes.headers['x-content-type-options'], 'nosniff');
    assert.equal(loginRes.headers['referrer-policy'], 'no-referrer');
    assert.equal(loginRes.headers['cross-origin-resource-policy'], 'same-site');
    assert.match(String(loginRes.headers['content-security-policy']), /default-src 'none'/);

    // Cookie flags (Constitution Rule 4)
    const setCookie = [].concat(loginRes.headers['set-cookie'] ?? []).join('; ');
    assert.match(setCookie, new RegExp(`${SESSION_COOKIE_NAME}=v1\\.`));
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /Secure/i);
    assert.match(setCookie, /SameSite=Strict/i);
    assert.match(setCookie, /Path=\//i);

    // Tampered cookie signature → 401 UNAUTHORIZED + cookie cleared
    const tamperedCookie = `${SESSION_COOKIE_NAME}=v1.eyJzdWIiOiIxMTExMTExMS0xMTExLTQxMTEtODExMS0xMTExMTExMTExMTEiLCJpYXQiOjE3MDAwMDAwMDAsImV4cCI6OTk5OTk5OTk5OX0.invalidsignature`;
    const tamperedRes = await sendRequest(app, {
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: tamperedCookie },
    });
    assert.equal(tamperedRes.status, 401);
    assert.equal(tamperedRes.json.error.code, 'UNAUTHORIZED');

    // Public registration cannot self-assign ADMIN
    const adminReg = await sendRequest(app, {
      method: 'POST',
      url: '/api/auth/register',
      body: {
        email: 'wannabe@crabink.test',
        username: 'wannabe_admin',
        displayName: 'Wannabe Admin',
        password: 'SuperLongPassword123!',
        role: 'ADMIN',
      },
    });
    assert.equal(adminReg.status, 422);
    assert.equal(adminReg.json.error.code, 'VALIDATION_ERROR');
  });
});
