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

import { authLimiter, createApp, parseAllowedOrigins } from '../../src/app.js';
import { createSessionToken, SESSION_COOKIE_NAME } from '../../src/middleware/auth.js';
import ArtistShowcase, { assertNoMongoOperators } from '../../src/models/mongoose/ArtistShowcase.js';
import authRoutes from '../../src/routes/authRoutes.js';
import artistRoutes from '../../src/routes/artistRoutes.js';
import tierRoutes from '../../src/routes/tierRoutes.js';
import orderRoutes from '../../src/routes/orderRoutes.js';
import paymentMethodRoutes from '../../src/routes/paymentMethodRoutes.js';
import walletRoutes from '../../src/routes/walletRoutes.js';
import adminRoutes from '../../src/routes/adminRoutes.js';
import { containsCardNumber, passesLuhn } from '../../src/controllers/validators.js';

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
// A real 1×1 PNG standing in for the private, unwatermarked final file.
const PNG_1PX_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const SECRET_FINAL_FILE_BYTES = Buffer.from(PNG_1PX_B64, 'base64');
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
    finalFiles: new Map([
      [IDS.order1, { mime_type: 'image/png', content: SECRET_FINAL_FILE_BYTES }],
    ]),
    // Account funds (005): balances, ledger rows and per-user archive/delete choices.
    wallets: new Map(),
    ledger: [],
    orderStates: new Map(), // 'orderId:userId' -> 'ARCHIVED' | 'DELETED'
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

  // Password change (authService.changePassword): lock + read the caller's hash, then update it
  if (/^SELECT password_hash FROM users WHERE id = \$1 AND is_active = TRUE FOR UPDATE$/i.test(normalized)) {
    const user = dbState.users.get(values[0]);
    return user?.is_active ? { rows: [{ password_hash: user.password_hash }], rowCount: 1 } : { rows: [], rowCount: 0 };
  }
  if (/^UPDATE users SET password_hash = \$2 WHERE id = \$1$/i.test(normalized)) {
    const user = dbState.users.get(values[0]);
    if (!user) return { rows: [], rowCount: 0 };
    user.password_hash = values[1];
    return { rows: [], rowCount: 1 };
  }

  // Saved payment method owned by the payer (bola.js loadOwnedPaymentMethod)
  if (/^SELECT id, user_id, card_type, brand, last4, exp_month, exp_year, cardholder_name, payment_ref, created_at FROM saved_payment_methods WHERE id = \$1 AND user_id = \$2 FOR SHARE$/i.test(normalized)) {
    const method = (dbState.paymentMethods ?? new Map()).get(values[0]);
    return method && method.user_id === values[1] ? { rows: [method], rowCount: 1 } : { rows: [], rowCount: 0 };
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
  if (/^SELECT id, client_id, artist_id, tier_id, status, deposit_paid, final_paid, sketch_approved, EXISTS \(SELECT 1 FROM order_user_states s WHERE s\.order_id = commission_orders\.id AND s\.user_id = \$2 AND s\.state = 'DELETED'\) AS deleted_for_user FROM commission_orders WHERE id = \$1( FOR UPDATE)?$/i.test(normalized)) {
    const order = dbState.orders.get(values[0]);
    const deleted = dbState.orderStates.get(`${values[0]}:${values[1]}`) === 'DELETED';
    return { rows: order ? [{ ...order, deleted_for_user: deleted }] : [], rowCount: order ? 1 : 0 };
  }

  // ---- Account funds (walletService) ----
  if (/^INSERT INTO user_wallets \(user_id\) VALUES/i.test(normalized)) {
    for (const id of values) if (!dbState.wallets.has(id)) dbState.wallets.set(id, 0);
    return { rows: [], rowCount: 0 };
  }
  if (/^SELECT user_id FROM user_wallets WHERE user_id = ANY\(\$1::uuid\[\]\) ORDER BY user_id FOR UPDATE$/i.test(normalized)) {
    return { rows: values[0].map((user_id) => ({ user_id })), rowCount: values[0].length };
  }
  if (/^SELECT balance_cents FROM user_wallets WHERE user_id = \$1( FOR UPDATE)?$/i.test(normalized)) {
    const has = dbState.wallets.has(values[0]);
    return { rows: has ? [{ balance_cents: dbState.wallets.get(values[0]) }] : [], rowCount: has ? 1 : 0 };
  }
  if (/^UPDATE user_wallets SET balance_cents = balance_cents - \$2 WHERE user_id = \$1 AND balance_cents >= \$2 RETURNING balance_cents$/i.test(normalized)) {
    const balance = dbState.wallets.get(values[0]) ?? 0;
    if (balance < values[1]) return { rows: [], rowCount: 0 };
    dbState.wallets.set(values[0], balance - values[1]);
    return { rows: [{ balance_cents: balance - values[1] }], rowCount: 1 };
  }
  if (/^UPDATE user_wallets SET balance_cents = balance_cents \+ \$2 WHERE user_id = \$1( RETURNING balance_cents)?$/i.test(normalized)) {
    const next = (dbState.wallets.get(values[0]) ?? 0) + values[1];
    dbState.wallets.set(values[0], next);
    return { rows: [{ balance_cents: next }], rowCount: 1 };
  }
  if (/^INSERT INTO wallet_transactions \(user_id, kind, method, amount_cents, payment_reference\) VALUES \(\$1, 'TOP_UP', 'CARD', \$2, \$3\) RETURNING/i.test(normalized)) {
    const row = { id: '00000000-0000-4000-8000-' + String(dbState.ledger.length + 1).padStart(12, '0'), user_id: values[0], kind: 'TOP_UP', stage: null, method: 'CARD', amount_cents: values[1], order_id: null, payment_reference: values[2], created_at: new Date() };
    dbState.ledger.push(row);
    return { rows: [row], rowCount: 1 };
  }
  if (/^INSERT INTO wallet_transactions \(user_id, kind, stage, method, amount_cents, order_id, payment_reference\) VALUES \(\$1, 'PAYMENT', \$3, \$4, \$5, \$6, \$7\), \(\$2, 'PAYOUT', \$3, NULL, \$5, \$6, \$7\)$/i.test(normalized)) {
    const [clientId, artistId, stage, method, amount, orderId, ref] = values;
    const base = { stage, amount_cents: amount, order_id: orderId, payment_reference: ref, created_at: new Date() };
    dbState.ledger.push({ ...base, id: `p-${dbState.ledger.length}`, user_id: clientId, kind: 'PAYMENT', method });
    dbState.ledger.push({ ...base, id: `o-${dbState.ledger.length}`, user_id: artistId, kind: 'PAYOUT', method: null });
    return { rows: [], rowCount: 2 };
  }
  if (/^WITH matches AS \( SELECT t\.id, t\.kind/i.test(normalized)) {
    const items = dbState.ledger.filter((t) => t.user_id === values[0] && (values[1] === null || t.kind === values[1]));
    return { rows: [{ total_items: items.length, items: items.map((t) => ({ ...t, created_at: t.created_at.toISOString() })) }], rowCount: 1 };
  }

  // ---- Per-user archive / delete (orderService) ----
  if (/^INSERT INTO order_user_states \(order_id, user_id, state\) VALUES \(\$1, \$2, '(ARCHIVED|DELETED)'\)/i.test(normalized)) {
    const state = /'DELETED'/.test(normalized) ? 'DELETED' : 'ARCHIVED';
    const key = `${values[0]}:${values[1]}`;
    if (state === 'DELETED' || !dbState.orderStates.has(key)) dbState.orderStates.set(key, state);
    return { rows: [], rowCount: 1 };
  }
  if (/^DELETE FROM order_user_states WHERE order_id = \$1 AND user_id = \$2 AND state = 'ARCHIVED'$/i.test(normalized)) {
    const key = `${values[0]}:${values[1]}`;
    if (dbState.orderStates.get(key) === 'ARCHIVED') dbState.orderStates.delete(key);
    return { rows: [], rowCount: 1 };
  }
  if (/^SELECT \(SELECT COUNT\(\*\)::int FROM order_user_states s WHERE s\.order_id = o\.id AND s\.state = 'DELETED'/i.test(normalized)) {
    const order = dbState.orders.get(values[0]);
    const both = order && ['client_id', 'artist_id'].every((k) => dbState.orderStates.get(`${values[0]}:${order[k]}`) === 'DELETED');
    const money = dbState.ledger.some((t) => t.order_id === values[0]);
    return { rows: order ? [{ both_deleted: both, money_moved: money, was_paid: order.deposit_paid || order.final_paid }] : [], rowCount: order ? 1 : 0 };
  }

  // Full order lookup (orderService.getOrderById)
  if (/^SELECT id, client_id, artist_id, tier_id, brief_summary,.*FROM commission_orders WHERE id = \$1$/i.test(normalized)) {
    const order = dbState.orders.get(values[0]);
    return { rows: order ? [{ ...order }] : [], rowCount: order ? 1 : 0 };
  }

  // Order stats lookup (orderService.getOrderById)
  if (/^SELECT \(SELECT COUNT\(\*\)::int FROM order_updates WHERE order_id = \$1\)/i.test(normalized)) {
    if (values[1] && dbState.orderStates.get(`${values[0]}:${values[1]}`) === 'ARCHIVED') {
      return { rows: [{ updates_count: dbState.updates.filter((u) => u.order_id === values[0]).length, has_active_dispute: false, archived: true }], rowCount: 1 };
    }
    const orderId = values[0];
    const updatesCount = dbState.updates.filter((u) => u.order_id === orderId).length;
    const hasActive = dbState.disputes.some(
      (d) => d.order_id === orderId && ['OPEN', 'UNDER_REVIEW'].includes(d.resolution_status),
    );
    return { rows: [{ updates_count: updatesCount, has_active_dispute: hasActive }], rowCount: 1 };
  }

  // View v_client_order_deliverables (DB-level NULL gating until COMPLETED with final_paid = TRUE)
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
          // Migration 007: unlocked only when COMPLETED with final_paid.
          unlocked: order.final_paid && order.status === 'COMPLETED',
          final_paid: order.final_paid && order.status === 'COMPLETED',
          final_asset_key: order.final_paid && order.status === 'COMPLETED' ? d.final_asset_key : null,
          final_file_sha256: order.final_paid && order.status === 'COMPLETED' ? d.final_file_sha256 : null,
          released_at: d.released_at,
          created_at: d.created_at,
          updated_at: d.updated_at,
        },
      ],
      rowCount: 1,
    };
  }

  // Final file download gate (deliverableService.getDeliverableFile)
  if (/^SELECT status, final_paid, artist_id = \$2 AS is_artist FROM commission_orders WHERE id = \$1 AND \(client_id = \$2 OR artist_id = \$2\)$/i.test(normalized)) {
    const order = dbState.orders.get(values[0]);
    const ok = order && (order.client_id === values[1] || order.artist_id === values[1]);
    return ok
      ? { rows: [{ status: order.status, final_paid: order.final_paid, is_artist: order.artist_id === values[1] }], rowCount: 1 }
      : { rows: [], rowCount: 0 };
  }
  if (/^SELECT f\.mime_type, f\.content FROM order_deliverable_files f JOIN order_deliverables d ON d\.id = f\.deliverable_id JOIN commission_orders o ON o\.id = d\.order_id WHERE d\.order_id = \$1 AND \( o\.artist_id = \$2 OR \(o\.client_id = \$2 AND o\.final_paid = TRUE AND o\.status = 'COMPLETED'\) \)$/i.test(normalized)) {
    const order = dbState.orders.get(values[0]);
    const file = dbState.finalFiles.get(values[0]);
    const ok = order && file && (order.artist_id === values[1]
      || (order.client_id === values[1] && order.final_paid && order.status === 'COMPLETED'));
    return ok ? { rows: [{ mime_type: file.mime_type, content: file.content }], rowCount: 1 } : { rows: [], rowCount: 0 };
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

  // Order parties: public names of both sides (orderService.addParties)
  if (/^SELECT u\.id, u\.username, u\.display_name, \(u\.is_active AND ap\.user_id IS NOT NULL\) AS has_artist_profile FROM users u LEFT JOIN artist_profiles ap ON ap\.user_id = u\.id WHERE u\.id = ANY\(\$1::uuid\[\]\)$/i.test(normalized)) {
    const rows = values[0]
      .map((id) => dbState.users.get(id))
      .filter(Boolean)
      .map((u) => ({
        id: u.id,
        username: u.username,
        display_name: u.display_name,
        has_artist_profile: u.is_active && dbState.artistProfiles.has(u.id),
      }));
    return { rows, rowCount: rows.length };
  }

  // Display name update (authService.updateDisplayName)
  if (/^UPDATE users SET display_name = \$2 WHERE id = \$1 AND is_active = TRUE RETURNING id, email, username, display_name, role, is_active, created_at, updated_at$/i.test(normalized)) {
    const user = dbState.users.get(values[0]);
    if (!user || !user.is_active) return { rows: [], rowCount: 0 };
    user.display_name = values[1];
    user.updated_at = new Date();
    return { rows: [{ ...user }], rowCount: 1 };
  }

  // ---- Dispute resolution & refunds (disputeService, migration 007) ----
  if (/^SELECT role, is_active FROM users WHERE id = \$1( FOR SHARE)?$/i.test(normalized)) {
    const user = dbState.users.get(values[0]);
    return user ? { rows: [{ role: user.role, is_active: user.is_active }], rowCount: 1 } : { rows: [], rowCount: 0 };
  }
  if (/^SELECT id, client_id, artist_id, status, deposit_paid, sketch_approved, final_paid FROM commission_orders WHERE id = \$1 FOR UPDATE$/i.test(normalized)) {
    const order = dbState.orders.get(values[0]);
    return order ? { rows: [{ ...order }], rowCount: 1 } : { rows: [], rowCount: 0 };
  }
  if (/^SELECT id, resolution_status FROM disputes WHERE order_id = \$1 AND resolution_status IN \('OPEN', 'UNDER_REVIEW'\) FOR UPDATE$/i.test(normalized)) {
    const rows = dbState.disputes
      .filter((d) => d.order_id === values[0] && ['OPEN', 'UNDER_REVIEW'].includes(d.resolution_status))
      .map((d) => ({ id: d.id, resolution_status: d.resolution_status }));
    return { rows, rowCount: rows.length };
  }
  if (/^SELECT EXISTS \(SELECT 1 FROM order_deliverables WHERE order_id = \$1\) AS has_deliverable$/i.test(normalized)) {
    return { rows: [{ has_deliverable: dbState.deliverables.has(values[0]) }], rowCount: 1 };
  }
  if (/^SELECT stage, method, amount_cents, created_at FROM wallet_transactions WHERE order_id = \$1 AND user_id = \$2 AND kind = 'PAYMENT' ORDER BY CASE stage WHEN 'DEPOSIT' THEN 0 ELSE 1 END$/i.test(normalized)) {
    const rows = dbState.ledger
      .filter((t) => t.order_id === values[0] && t.user_id === values[1] && t.kind === 'PAYMENT')
      .sort((a, b) => (a.stage === 'DEPOSIT' ? 0 : 1) - (b.stage === 'DEPOSIT' ? 0 : 1));
    return { rows, rowCount: rows.length };
  }
  if (/^INSERT INTO wallet_transactions \(user_id, kind, stage, method, amount_cents, order_id, payment_reference\) VALUES \(\$1, 'REFUND', \$3, \$4, \$5, \$6, \$7\), \(\$2, 'REFUND', \$3, NULL, \$5, \$6, \$7\)$/i.test(normalized)) {
    const [clientId, artistId, stage, method, amount, orderId, ref] = values;
    const dup = dbState.ledger.some((t) => t.kind === 'REFUND' && t.order_id === orderId && t.stage === stage);
    if (dup) throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505', severity: 'ERROR' });
    const base = { stage, amount_cents: amount, order_id: orderId, payment_reference: ref, created_at: new Date() };
    dbState.ledger.push({ ...base, id: `r-${dbState.ledger.length}`, user_id: clientId, kind: 'REFUND', method });
    dbState.ledger.push({ ...base, id: `r-${dbState.ledger.length}`, user_id: artistId, kind: 'REFUND', method: null });
    return { rows: [], rowCount: 2 };
  }
  if (/^UPDATE disputes SET resolution_status = \$2, resolution_notes = \$3, resolved_by_admin_id = \$4, resolved_at = NOW\(\) WHERE id = \$1 RETURNING/i.test(normalized)) {
    const d = dbState.disputes.find((x) => x.id === values[0]);
    Object.assign(d, { resolution_status: values[1], resolution_notes: values[2], resolved_by_admin_id: values[3], resolved_at: new Date(), updated_at: new Date() });
    return { rows: [{ ...d }], rowCount: 1 };
  }
  if (/^UPDATE commission_orders SET status = \$2::varchar, next_update_due_at = CASE/i.test(normalized)) {
    const order = dbState.orders.get(values[0]);
    if (!order || order.status !== 'DISPUTED') return { rows: [], rowCount: 0 };
    order.status = values[1];
    order.next_update_due_at = null;
    return { rows: [{ ...order }], rowCount: 1 };
  }
  if (/^DELETE FROM order_user_states WHERE order_id = \$1$/i.test(normalized)) {
    for (const key of [...dbState.orderStates.keys()]) if (key.startsWith(`${values[0]}:`)) dbState.orderStates.delete(key);
    return { rows: [], rowCount: 0 };
  }
  // Admin review queue (disputeService.listActiveDisputes)
  if (/^WITH active AS \( SELECT d\.id, d\.order_id/i.test(normalized)) {
    const [status, limit, offset] = values;
    const active = dbState.disputes
      .filter((d) => ['OPEN', 'UNDER_REVIEW'].includes(d.resolution_status) && (status === null || d.resolution_status === status))
      .sort((a, b) => a.created_at - b.created_at);
    const items = active.slice(offset, offset + limit).map((d) => {
      const o = dbState.orders.get(d.order_id);
      const payments = dbState.ledger
        .filter((t) => t.order_id === o.id && t.user_id === o.client_id && t.kind === 'PAYMENT')
        .map((t) => ({ stage: t.stage, method: t.method, amount_cents: t.amount_cents, created_at: t.created_at.toISOString() }));
      return {
        ...d,
        created_at: d.created_at.toISOString(),
        updated_at: d.updated_at.toISOString(),
        client_id: o.client_id,
        artist_id: o.artist_id,
        order_status: o.status,
        brief_summary: o.brief_summary,
        piece_title: dbState.tiers.get(o.tier_id).title,
        agreed_price_cents: o.agreed_price_cents,
        deposit_amount_cents: o.deposit_amount_cents,
        final_amount_cents: o.final_amount_cents,
        deposit_paid: o.deposit_paid,
        final_paid: o.final_paid,
        order_created_at: o.created_at.toISOString(),
        has_deliverable: dbState.deliverables.has(o.id),
        payments,
      };
    });
    return { rows: [{ total_items: active.length, items }], rowCount: 1 };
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
      const rawBytes = Buffer.concat(socket.chunks);
      const raw = rawBytes.toString('utf8');
      const byteSep = rawBytes.indexOf('\r\n\r\n');
      const bodyBytes = byteSep >= 0 ? rawBytes.subarray(byteSep + 4) : Buffer.alloc(0);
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
        bodyBytes,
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
  it('matches all 38 operations in docs/openapi.json 1:1 with zero undeclared routes', () => {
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
      ...collect(paymentMethodRoutes, '/api/payment-methods'),
      ...collect(walletRoutes, '/api/wallet'),
      ...collect(adminRoutes, '/api/admin'),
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
      ['GET', `/api/orders/${IDS.order1}/deliverable/file`],
      ['POST', `/api/orders/${IDS.order1}/pay-final`],
      ['GET', `/api/orders/${IDS.order1}/dispute`],
      ['POST', `/api/orders/${IDS.order1}/dispute`],
      ['GET', '/api/payment-methods'],
      ['PUT', `/api/orders/${IDS.order1}/archive`],
      ['DELETE', `/api/orders/${IDS.order1}/archive`],
      ['DELETE', `/api/orders/${IDS.order1}`],
      ['GET', '/api/wallet'],
      ['GET', '/api/wallet/transactions'],
      ['POST', '/api/wallet/top-ups'],
      ['POST', '/api/payment-methods'],
      ['DELETE', `/api/payment-methods/${IDS.missingUuid}`],
      ['PATCH', '/api/auth/password'],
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
      { method: 'GET', url: `/api/orders/${IDS.order1}/deliverable/file` },
      { method: 'PUT', url: `/api/orders/${IDS.order1}/archive` },
      { method: 'DELETE', url: `/api/orders/${IDS.order1}/archive` },
      { method: 'DELETE', url: `/api/orders/${IDS.order1}` },
      { method: 'POST', url: `/api/orders/${IDS.order1}/pay-final`, body: { paymentReference: 'pay_evil_3', paymentSource: 'ACCOUNT_FUNDS' } },
      { method: 'GET', url: `/api/orders/${IDS.order1}/deliverable/file?download=true` },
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

  it('portfolio images: only http(s) or real raster data:image URLs; scripts, SVG and mislabelled data → 422', async () => {
    const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const rejected = [
      'javascript:alert(1)',
      'data:text/html,<script>1</script>',
      'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9ImFsZXJ0KDEpIi8+',
      `data:image/png;base64,${Buffer.from('<script>alert(1)</script>').toString('base64')}`, // not really a PNG
      '//evil.example/x.png',
      `data:image/png;base64,iVBORw0KGgoA${'A'.repeat(300000)}`, // over 300000 characters
    ];
    for (const imageUrl of rejected) {
      const res = await sendRequest(app, {
        method: 'PATCH',
        url: `/api/artists/${IDS.bobArtist}`,
        headers: { cookie: makeCookieHeader(IDS.bobArtist) },
        body: { showcase: { portfolioSamples: [{ title: 'Piece', medium: 'Ink', imageUrl }] } },
      });
      assert.equal(res.status, 422, `Expected 422 for imageUrl ${imageUrl.slice(0, 40)}`);
      assert.equal(res.json.error.code, 'VALIDATION_ERROR');
    }

    // The MongoDB model enforces the same rule as a second layer.
    const svg = new ArtistShowcase({
      postgresUserId: IDS.bobArtist,
      portfolioSamples: [{ title: 'x', medium: 'Ink', imageUrl: 'data:image/svg+xml;base64,PHN2Zz4=' }],
    });
    assert.ok(svg.validateSync()?.errors['portfolioSamples.0.imageUrl']);
    const png = new ArtistShowcase({
      postgresUserId: IDS.bobArtist,
      portfolioSamples: [{ title: 'x', medium: 'Ink', imageUrl: PNG_1PX }],
    });
    assert.equal(png.validateSync(), undefined);
  });

  it('body limits: anonymous requests stay at 100 KB even on artist routes (413)', async () => {
    const res = await sendRequest(app, {
      method: 'PATCH',
      url: `/api/artists/${IDS.bobArtist}`,
      body: { bio: 'x'.repeat(200_000) },
    });
    assert.equal(res.status, 413);
    assert.equal(res.json.error.code, 'PAYLOAD_TOO_LARGE');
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

    // Public sign-up is CLIENT-only: ARTIST and BOTH come from artist onboarding (POST /api/artists).
    for (const role of ['ARTIST', 'BOTH']) {
      const sellerReg = await sendRequest(app, {
        method: 'POST',
        url: '/api/auth/register',
        body: {
          email: `wannabe_${role.toLowerCase()}@crabink.test`,
          username: `wannabe_${role.toLowerCase()}`,
          displayName: 'Wannabe Seller',
          password: 'SuperLongPassword123!',
          role,
        },
      });
      assert.equal(sellerReg.status, 422, role);
      assert.equal(sellerReg.json.error.code, 'VALIDATION_ERROR');
      assert.ok(sellerReg.json.error.details.some((d) => d.field === 'role'), role);
    }
  });
});

// ===========================================================================
// 6. Saved Payment Methods: card numbers and CVV are never accepted
// ===========================================================================
describe('6. Saved Payment Methods & Card Data Rejection', () => {
  const META = { cardType: 'CREDIT', brand: 'VISA', last4: '4242', expMonth: 12, expYear: 2099, cardholderName: 'Alice Client' };

  it('Luhn: accepts valid test numbers, rejects typos, and only flags 13–19 digit runs', () => {
    assert.equal(passesLuhn('4242424242424242'), true);
    assert.equal(passesLuhn('4000056655665556'), true);
    assert.equal(passesLuhn('4242424242424241'), false);
    assert.equal(containsCardNumber('ref 4242 4242 4242 4242'), true);
    assert.equal(containsCardNumber('4242-4242-4242-4242'), true);
    assert.equal(containsCardNumber('CRAB-DEMO-DEP-7K2M9QXA'), false);
    assert.equal(containsCardNumber('4242424242424241'), false); // fails Luhn
    assert.equal(containsCardNumber('1'.repeat(25)), false); // too long to be a card
  });

  it('rejects raw card numbers and security codes on save, at any depth and in any spelling (422)', async () => {
    const cookie = makeCookieHeader(IDS.aliceClient);
    const bodies = [
      { ...META, cardNumber: '4242424242424242' },
      { ...META, card_number: '4242 4242 4242 4242' },
      { ...META, number: '4242424242424242' },
      { ...META, pan: '4242424242424242' },
      { ...META, cvv: '123' },
      { ...META, CVC: '123' },
      { ...META, securityCode: '123' },
      { ...META, extra: { nested: [{ cvv2: '123' }] } },
      { ...META, cardholderName: 'Alice 4242424242424242' },
      { ...META, last4: '4242424242424242' },
    ];
    for (const body of bodies) {
      const res = await sendRequest(app, { method: 'POST', url: '/api/payment-methods', headers: { cookie }, body });
      assert.equal(res.status, 422, `Expected 422 for ${JSON.stringify(body).slice(0, 90)}`);
      assert.equal(res.json.error.code, 'VALIDATION_ERROR');
      assert.ok(!JSON.stringify(res.json).includes('4242424242424242'), 'card number must not be echoed back');
    }
  });

  it('rejects spoofed owners, bad metadata, expired cards and malformed ids before any query (422)', async () => {
    const cookie = makeCookieHeader(IDS.aliceClient);
    const bad = [
      { ...META, userId: IDS.malloryAttacker },
      { ...META, user_id: IDS.malloryAttacker },
      { ...META, cardType: 'PREPAID' },
      { ...META, brand: 'UNKNOWN' },
      { ...META, last4: '42a2' },
      { ...META, expMonth: 13 },
      { ...META, expYear: 2001 },
      { ...META, cardholderName: 'A' },
      { ...META, paymentRef: 'pm_attacker_chosen' },
    ];
    for (const body of bad) {
      const res = await sendRequest(app, { method: 'POST', url: '/api/payment-methods', headers: { cookie }, body });
      assert.equal(res.status, 422, `Expected 422 for ${JSON.stringify(body).slice(0, 90)}`);
    }
    const del = await sendRequest(app, { method: 'DELETE', url: '/api/payment-methods/1%20OR%201=1', headers: { cookie } });
    assert.equal(del.status, 422);
  });

  it('checkout bodies: a card number in paymentReference, raw card keys, or a malformed saved-method id → 422', async () => {
    const cookie = makeCookieHeader(IDS.aliceClient);
    const bodies = [
      { paymentReference: 'CARD-4242424242424242' },
      { paymentReference: 'CRAB-DEMO-DEP-ABCD2345', cvv: '123' },
      { paymentReference: 'CRAB-DEMO-DEP-ABCD2345', cardNumber: '4242424242424242' },
      { paymentReference: 'CRAB-DEMO-DEP-ABCD2345', idempotencyKey: 'dep_4242 4242 4242 4242' },
      { paymentReference: 'CRAB-DEMO-DEP-ABCD2345', savedPaymentMethodId: "' OR 1=1 --" },
    ];
    for (const url of [`/api/orders/${IDS.order1}/pay-deposit`, `/api/orders/${IDS.order1}/pay-final`]) {
      for (const body of bodies) {
        const res = await sendRequest(app, { method: 'POST', url, headers: { cookie }, body });
        assert.equal(res.status, 422, `Expected 422 for ${url} ${JSON.stringify(body)}`);
        assert.equal(res.json.error.code, 'VALIDATION_ERROR');
      }
    }
  });

  it("a third party cannot pay another user's order even with a saved method (403 before the method is looked up)", async () => {
    const res = await sendRequest(app, {
      method: 'POST',
      url: `/api/orders/${IDS.order1}/pay-deposit`,
      headers: { cookie: makeCookieHeader(IDS.malloryAttacker) },
      body: { paymentReference: 'CRAB-DEMO-DEP-ABCD2345', savedPaymentMethodId: IDS.missingUuid },
    });
    assert.equal(res.status, 403);
  });
});

// ===========================================================================
// 7. Uploaded final pieces: Asset Gate on the private file download
// ===========================================================================
describe('7. Final Piece Uploads & Gated File Download', () => {
  const fileUrl = `/api/orders/${IDS.order1}/deliverable/file`;
  const PNG = `data:image/png;base64,${PNG_1PX_B64}`;

  it('locks the private file (403) for the client until the order is COMPLETED with final_paid, without leaking bytes', async () => {
    for (const user of [IDS.aliceClient, IDS.malloryAttacker]) {
      const res = await sendRequest(app, { method: 'GET', url: fileUrl, headers: { cookie: makeCookieHeader(user) } });
      assert.equal(res.status, 403);
      assert.equal(res.json.error.code, 'FORBIDDEN');
      assert.equal(res.bodyBytes.includes(SECRET_FINAL_FILE_BYTES), false);
    }
    // Paid but not COMPLETED (e.g. a status mismatch) is still locked for the client.
    dbState.orders.get(IDS.order1).final_paid = true;
    const halfway = await sendRequest(app, { method: 'GET', url: fileUrl, headers: { cookie: makeCookieHeader(IDS.aliceClient) } });
    assert.equal(halfway.status, 403);
  });

  it('the artist who uploaded the file can view it before the final payment; it stays private (no-store)', async () => {
    const res = await sendRequest(app, { method: 'GET', url: fileUrl, headers: { cookie: makeCookieHeader(IDS.bobArtist) } });
    assert.equal(res.status, 200);
    assert.ok(res.bodyBytes.equals(SECRET_FINAL_FILE_BYTES));
    assert.equal(res.headers['cache-control'], 'private, no-store');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
  });

  it('serves the exact bytes to the client and artist after final payment, with no-store / nosniff headers; Mallory still gets 403', async () => {
    const order = dbState.orders.get(IDS.order1);
    order.final_paid = true;
    order.status = 'COMPLETED';

    for (const user of [IDS.aliceClient, IDS.bobArtist]) {
      const res = await sendRequest(app, { method: 'GET', url: fileUrl, headers: { cookie: makeCookieHeader(user) } });
      assert.equal(res.status, 200);
      assert.equal(res.headers['content-type'], 'image/png');
      assert.equal(res.headers['cache-control'], 'private, no-store');
      assert.equal(res.headers['x-content-type-options'], 'nosniff');
      assert.match(res.headers['content-disposition'], /^inline; filename="crabink-order-[0-9a-f]{8}-final\.png"$/);
      assert.ok(res.bodyBytes.equals(SECRET_FINAL_FILE_BYTES));
    }

    const dl = await sendRequest(app, {
      method: 'GET',
      url: `${fileUrl}?download=true`,
      headers: { cookie: makeCookieHeader(IDS.aliceClient) },
    });
    assert.equal(dl.status, 200);
    assert.match(dl.headers['content-disposition'], /^attachment;/);

    const mallory = await sendRequest(app, { method: 'GET', url: fileUrl, headers: { cookie: makeCookieHeader(IDS.malloryAttacker) } });
    assert.equal(mallory.status, 403);
    assert.equal(mallory.bodyBytes.includes(SECRET_FINAL_FILE_BYTES), false);

    const badFlag = await sendRequest(app, { method: 'GET', url: `${fileUrl}?download=maybe`, headers: { cookie: makeCookieHeader(IDS.aliceClient) } });
    assert.equal(badFlag.status, 422);
  });

  it('returns 404 after payment when the final piece was a link or storage key, not an upload', async () => {
    const order = dbState.orders.get(IDS.order1);
    order.final_paid = true;
    order.status = 'COMPLETED';
    dbState.finalFiles.delete(IDS.order1);
    const res = await sendRequest(app, { method: 'GET', url: fileUrl, headers: { cookie: makeCookieHeader(IDS.aliceClient) } });
    assert.equal(res.status, 404);
  });

  it('rejects ambiguous, spoofed or unsafe final-piece submissions with 422 before touching the order', async () => {
    const artist = makeCookieHeader(IDS.bobArtist);
    const preview = 'https://cdn.crabink.test/previews/p.jpg';
    const bodies = [
      { watermarkPreviewUrl: preview }, // no final source
      { watermarkPreviewUrl: preview, finalImage: PNG, finalAssetKey: 'deliverables/x.png' }, // two sources
      { watermarkPreviewUrl: preview, finalImage: PNG, finalAssetUrl: 'https://files.test/x.png' },
      { watermarkPreviewUrl: preview, finalImage: PNG, finalFileSha256: 'b'.repeat(64) }, // server computes it
      { watermarkPreviewUrl: preview, finalImage: 'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9ImFsZXJ0KDEpIi8+' },
      { watermarkPreviewUrl: preview, finalImage: `data:image/png;base64,${Buffer.from('<script>1</script>').toString('base64')}` },
      { watermarkPreviewUrl: preview, finalAssetUrl: 'http://files.test/x.png' }, // https only
      { watermarkPreviewUrl: preview, finalAssetUrl: 'javascript:alert(1)' },
      { watermarkPreviewUrl: 'javascript:alert(1)', finalImage: PNG },
      { watermarkPreviewUrl: 'data:image/svg+xml;base64,PHN2Zy8+', finalImage: PNG },
      { watermarkPreviewUrl: preview, finalImage: PNG, client_id: IDS.aliceClient },
    ];
    for (const body of bodies) {
      recordedQueries.length = 0;
      const res = await sendRequest(app, { method: 'POST', url: `/api/orders/${IDS.order1}/deliverable`, headers: { cookie: artist }, body });
      assert.equal(res.status, 422, `Expected 422 for ${JSON.stringify(body).slice(0, 120)}`);
      assert.equal(res.json.error.code, 'VALIDATION_ERROR');
      assert.equal(
        recordedQueries.some((q) => /^(INSERT|UPDATE|DELETE) |order_deliverable/i.test(q.text)),
        false,
        `No deliverable query may run for an invalid submission: ${recordedQueries.map((q) => q.text).join(' | ')}`,
      );
    }
  });

  it('keeps the 12 MB body allowance for authenticated deliverable uploads only (anonymous stays at 100 KB → 413)', async () => {
    const big = { watermarkPreviewUrl: 'https://cdn.crabink.test/p.jpg', finalImage: `data:image/png;base64,${'A'.repeat(200000)}` };
    const anon = await sendRequest(app, { method: 'POST', url: `/api/orders/${IDS.order1}/deliverable`, body: big });
    assert.equal(anon.status, 413);
  });
});

// ===========================================================================
// 8. Account funds, payouts and per-user archive / delete
// ===========================================================================
describe('8. Account Funds, Payouts & Order Archive/Delete', () => {
  const alice = () => makeCookieHeader(IDS.aliceClient);
  const bob = () => makeCookieHeader(IDS.bobArtist);
  const mallory = () => makeCookieHeader(IDS.malloryAttacker);
  const topUp = (cookie, body) => sendRequest(app, { method: 'POST', url: '/api/wallet/top-ups', headers: { cookie }, body });
  // Metadata of a card entered for one top-up (its number and CVV stay in the browser).
  const CARD = { cardType: 'DEBIT', brand: 'VISA', last4: '4242', expMonth: 12, expYear: new Date().getUTCFullYear() + 3 };
  const payFinal = (cookie, body) => sendRequest(app, { method: 'POST', url: `/api/orders/${IDS.order1}/pay-final`, headers: { cookie }, body });

  it('top-ups: CLIENT/BOTH only, bounded amounts, no card data; the balance is per user', async () => {
    const ok = await topUp(alice(), { amountCents: 2000, paymentReference: 'CRAB-DEMO-TOP-ABCD', newCard: CARD });
    assert.equal(ok.status, 201);
    assert.equal(ok.json.wallet.balanceCents, 2000);
    assert.equal(ok.json.transaction.kind, 'TOP_UP');
    assert.equal(ok.json.transaction.balanceChangeCents, 2000);

    assert.equal((await topUp(bob(), { amountCents: 2000, paymentReference: 'CRAB-DEMO-TOP-BOB1', newCard: CARD })).status, 403, 'seller-only accounts cannot add funds');
    for (const body of [
      { amountCents: 99, paymentReference: 'CRAB-DEMO-TOP-LOW1', newCard: CARD },
      { amountCents: 100001, paymentReference: 'CRAB-DEMO-TOP-HIGH', newCard: CARD },
      { amountCents: 10.5, paymentReference: 'CRAB-DEMO-TOP-FRAC', newCard: CARD },
      { amountCents: 1000, paymentReference: 'ref 4242424242424242', newCard: CARD },
      { amountCents: 1000, paymentReference: 'CRAB-DEMO-TOP-CVV1', cvv: '123', newCard: CARD },
      { amountCents: 1000, paymentReference: 'CRAB-DEMO-TOP-USER', userId: IDS.malloryAttacker, newCard: CARD },
    ]) {
      const res = await topUp(alice(), body);
      assert.equal(res.status, 422, JSON.stringify(body));
    }

    const mine = await sendRequest(app, { method: 'GET', url: '/api/wallet', headers: { cookie: alice() } });
    assert.equal(mine.json.balanceCents, 2000);
    assert.equal(mine.json.canAddFunds, true);
    const theirs = await sendRequest(app, { method: 'GET', url: '/api/wallet', headers: { cookie: mallory() } });
    assert.equal(theirs.json.balanceCents, 0, "another user's top-up never shows up");
    const artist = await sendRequest(app, { method: 'GET', url: '/api/wallet', headers: { cookie: bob() } });
    assert.equal(artist.json.canAddFunds, false);
    const ledger = await sendRequest(app, { method: 'GET', url: '/api/wallet/transactions', headers: { cookie: mallory() } });
    assert.deepEqual(ledger.json.items, [], 'ledger is scoped to req.user.id');
  });

  it('top-ups are paid by card: exactly one of a saved card (owned, not expired) or card metadata; never the number', async () => {
    const thisYear = new Date().getUTCFullYear();
    const savedRow = (id, userId, expYear) => ({
      id, user_id: userId, card_type: 'CREDIT', brand: 'VISA', last4: '1111', exp_month: 12, exp_year: expYear,
      cardholder_name: 'Card Holder', payment_ref: 'pm_0123456789abcdef', created_at: new Date('2026-11-01T00:00:00.000Z'),
    });
    const aliceCard = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const aliceOldCard = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const malloryCard = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    dbState.paymentMethods = new Map([
      [aliceCard, savedRow(aliceCard, IDS.aliceClient, thisYear + 2)],
      [aliceOldCard, savedRow(aliceOldCard, IDS.aliceClient, thisYear - 1)],
      [malloryCard, savedRow(malloryCard, IDS.malloryAttacker, thisYear + 2)],
    ]);
    const base = { amountCents: 1000, paymentReference: 'CRAB-DEMO-TOP-CARD' };

    for (const body of [
      base, // no card at all
      { ...base, newCard: CARD, savedPaymentMethodId: aliceCard }, // both
      { ...base, newCard: { ...CARD, expYear: thisYear - 1 } }, // expired
      { ...base, newCard: { ...CARD, last4: '42' } },
      { ...base, newCard: { ...CARD, brand: 'GIFT' } },
      { ...base, newCard: { ...CARD, number: '4242424242424242' } }, // a full number is card data
      { ...base, newCard: { ...CARD, cvv: '123' } },
      { ...base, newCard: 'VISA 4242' },
      { ...base, card: CARD }, // a key named card is refused as card data
      { ...base, newCard: { ...CARD, $where: '1' } },
      { ...base, savedPaymentMethodId: 'not-a-uuid' },
    ]) {
      const res = await topUp(alice(), body);
      assert.equal(res.status, 422, JSON.stringify(body));
    }
    assert.equal(dbState.wallets.get(IDS.aliceClient) ?? 0, 0, 'refused top-ups add nothing');

    const theirs = await topUp(alice(), { ...base, savedPaymentMethodId: malloryCard });
    assert.equal(theirs.status, 404, "another user's saved card is not found");
    assert.equal((await topUp(alice(), { ...base, savedPaymentMethodId: aliceOldCard })).status, 422, 'an expired saved card');
    assert.equal(dbState.wallets.get(IDS.aliceClient) ?? 0, 0);

    const saved = await topUp(alice(), { ...base, savedPaymentMethodId: aliceCard });
    assert.equal(saved.status, 201, saved.text);
    const typed = await topUp(alice(), { ...base, paymentReference: 'CRAB-DEMO-TOP-NEW1', newCard: CARD });
    assert.equal(typed.status, 201, typed.text);
    assert.equal(typed.json.wallet.balanceCents, 2000);
    assert.equal(/4242424242424242/.test(JSON.stringify(recordedQueries)), false, 'no card number ever reaches SQL');
  });

  it('paying with account funds: blocked with 409 INSUFFICIENT_FUNDS when the balance is too low; source/card mixes → 422', async () => {
    const low = await payFinal(alice(), { paymentReference: 'CRAB-DEMO-FIN-LOW1', paymentSource: 'ACCOUNT_FUNDS' });
    assert.equal(low.status, 409);
    assert.equal(low.json.error.code, 'INSUFFICIENT_FUNDS');
    assert.equal(low.json.error.details[0].field, 'paymentSource');
    assert.equal(dbState.ledger.length, 0, 'no ledger entry for a refused payment');

    const mixed = await payFinal(alice(), { paymentReference: 'CRAB-DEMO-FIN-MIX1', paymentSource: 'ACCOUNT_FUNDS', savedPaymentMethodId: IDS.missingUuid });
    assert.equal(mixed.status, 422);
    const bad = await payFinal(alice(), { paymentReference: 'CRAB-DEMO-FIN-BAD1', paymentSource: 'GIFT_CARD' });
    assert.equal(bad.status, 422);
  });

  it('paying with enough funds debits the client and credits the artist, with PAYMENT and PAYOUT ledger entries', async () => {
    dbState.wallets.set(IDS.aliceClient, 10000);
    const res = await payFinal(alice(), { paymentReference: 'CRAB-DEMO-FIN-OK01', paymentSource: 'ACCOUNT_FUNDS' });
    assert.equal(res.status, 200);
    const amount = dbState.orders.get(IDS.order1).final_amount_cents;
    assert.equal(dbState.wallets.get(IDS.aliceClient), 10000 - amount);
    assert.equal(dbState.wallets.get(IDS.bobArtist), amount);
    const payout = await sendRequest(app, { method: 'GET', url: '/api/wallet/transactions?kind=PAYOUT', headers: { cookie: bob() } });
    assert.equal(payout.status, 200);
    assert.equal(payout.json.items.length, 1);
    assert.deepEqual(
      [payout.json.items[0].kind, payout.json.items[0].stage, payout.json.items[0].amountCents, payout.json.items[0].balanceChangeCents],
      ['PAYOUT', 'FINAL', amount, amount],
    );
    const payment = await sendRequest(app, { method: 'GET', url: '/api/wallet/transactions', headers: { cookie: alice() } });
    assert.equal(payment.json.items[0].balanceChangeCents, -amount);
  });

  it('a card payment still credits the artist and records the stage', async () => {
    const res = await payFinal(alice(), { paymentReference: 'CRAB-DEMO-FIN-CARD' });
    assert.equal(res.status, 200);
    const amount = dbState.orders.get(IDS.order1).final_amount_cents;
    assert.equal(dbState.wallets.get(IDS.bobArtist), amount);
    assert.equal(dbState.wallets.get(IDS.aliceClient), 0);
    assert.deepEqual(dbState.ledger.map((t) => [t.kind, t.method, t.stage]), [['PAYMENT', 'CARD', 'FINAL'], ['PAYOUT', null, 'FINAL']]);
  });

  it('wallet routes: ADMIN accounts get 403', async () => {
    dbState.users.get(IDS.malloryAttacker).role = 'ADMIN';
    for (const [method, url, body] of [['GET', '/api/wallet'], ['GET', '/api/wallet/transactions'], ['POST', '/api/wallet/top-ups', { amountCents: 1000, paymentReference: 'CRAB-DEMO-TOP-ADM1', newCard: CARD }]]) {
      const res = await sendRequest(app, { method, url, headers: { cookie: mallory() }, body });
      assert.equal(res.status, 403, `${method} ${url}`);
    }
  });

  it('archive / delete: only for closed orders (409 while open); per user; deleted orders 404 for that user only', async () => {
    const url = `/api/orders/${IDS.order1}`;
    // AWAITING_FINAL_PAYMENT is still open.
    assert.equal((await sendRequest(app, { method: 'PUT', url: `${url}/archive`, headers: { cookie: alice() } })).status, 409);
    assert.equal((await sendRequest(app, { method: 'DELETE', url, headers: { cookie: alice() } })).status, 409);

    const order = dbState.orders.get(IDS.order1);
    order.status = 'COMPLETED';
    order.final_paid = true;

    const archived = await sendRequest(app, { method: 'PUT', url: `${url}/archive`, headers: { cookie: alice() } });
    assert.equal(archived.status, 200);
    assert.deepEqual(archived.json, { orderId: IDS.order1, archived: true });
    assert.equal((await sendRequest(app, { method: 'GET', url, headers: { cookie: alice() } })).json.archived, true);
    assert.equal((await sendRequest(app, { method: 'GET', url, headers: { cookie: bob() } })).json.archived, false, "the artist's view is unaffected");
    const restored = await sendRequest(app, { method: 'DELETE', url: `${url}/archive`, headers: { cookie: alice() } });
    assert.deepEqual(restored.json, { orderId: IDS.order1, archived: false });

    // Mallory can neither archive nor delete someone else's order.
    assert.equal((await sendRequest(app, { method: 'DELETE', url, headers: { cookie: mallory() } })).status, 403);

    const deleted = await sendRequest(app, { method: 'DELETE', url, headers: { cookie: alice() } });
    assert.equal(deleted.status, 204);
    assert.equal(deleted.bodyText, '');
    for (const [method, u] of [['GET', url], ['GET', `${url}/updates`], ['GET', `${url}/deliverable`], ['PUT', `${url}/archive`], ['DELETE', url]]) {
      assert.equal((await sendRequest(app, { method, url: u, headers: { cookie: alice() } })).status, 404, `${method} ${u} after delete`);
    }
    assert.equal((await sendRequest(app, { method: 'GET', url, headers: { cookie: bob() } })).status, 200, 'still there for the artist');
    assert.ok(dbState.orders.has(IDS.order1), 'a paid order is never removed from the database');
  });
});

// ===========================================================================
// 9. Account settings: display name, auto-close limit, order parties
// ===========================================================================
describe('9. Display Name, Auto-Close Limit & Order Parties', () => {
  const alice = () => makeCookieHeader(IDS.aliceClient);
  const bob = () => makeCookieHeader(IDS.bobArtist);
  const mallory = () => makeCookieHeader(IDS.malloryAttacker);
  const rename = (cookie, body) => sendRequest(app, { method: 'PATCH', url: '/api/auth/me', headers: cookie ? { cookie } : {}, body });

  it('PATCH /api/auth/me renames only the caller; username, email, id and role are read-only', async () => {
    assert.equal((await rename(null, { displayName: 'Nobody' })).status, 401);

    for (const body of [
      {},
      { displayName: '   ' },
      { displayName: 'x'.repeat(101) },
      { displayName: 42 },
      { displayName: 'Mallory', username: 'alice_user' },
      { displayName: 'Mallory', email: 'alice@crabink.test' },
      { displayName: 'Mallory', id: IDS.aliceClient },
      { displayName: 'Mallory', role: 'ADMIN' },
      { displayName: { $ne: '' } },
    ]) {
      const res = await rename(mallory(), body);
      assert.equal(res.status, 422, JSON.stringify(body));
    }
    assert.equal(
      recordedQueries.some((q) => /^UPDATE users/i.test(q.text)),
      false,
      'a refused rename never reaches the database',
    );
    const aliceBefore = dbState.users.get(IDS.aliceClient).display_name;

    const ok = await rename(mallory(), { displayName: '  Mallory the Crab  ' });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.user.id, IDS.malloryAttacker);
    assert.equal(ok.json.user.displayName, 'Mallory the Crab', 'trimmed before saving');
    assert.equal(ok.json.user.username, 'mallory_user');
    assert.equal(ok.json.user.password_hash, undefined);
    assert.equal(ok.json.user.passwordHash, undefined);
    const update = recordedQueries.find((q) => /^UPDATE users SET display_name/i.test(q.text));
    assert.deepEqual(update.values, [IDS.malloryAttacker, 'Mallory the Crab'], 'the row is always req.user.id');
    assert.equal(dbState.users.get(IDS.aliceClient).display_name, aliceBefore, "nobody else's name changes");
  });

  it('commissionCap: only the artist sets their own; null or 1..100; non-integers and operators → 422', async () => {
    const patch = (cookie, id, body) => sendRequest(app, { method: 'PATCH', url: `/api/artists/${id}`, headers: { cookie }, body });
    assert.equal((await patch(mallory(), IDS.bobArtist, { commissionCap: 1 })).status, 403, "Mallory can't close Bob's shop");
    assert.equal((await patch(alice(), IDS.bobArtist, { commissionCap: null })).status, 403);
    for (const commissionCap of [0, 101, 2.5, '3', true, { $gt: 0 }, [3]]) {
      const res = await patch(bob(), IDS.bobArtist, { commissionCap });
      assert.equal(res.status, 422, JSON.stringify(commissionCap));
      assert.match(res.json.error.details[0].field, /commissionCap/); // operators are caught earlier, as body.commissionCap.$gt
    }
    assert.equal(
      recordedQueries.some((q) => /artist_profiles/i.test(q.text) && /^(UPDATE|SELECT user_id FROM artist_profiles)/i.test(q.text)),
      false,
      'refused before any artist_profiles row is touched',
    );
  });

  it('order parties: public names of both sides for readers of the order only, never an email', async () => {
    const res = await sendRequest(app, { method: 'GET', url: `/api/orders/${IDS.order1}`, headers: { cookie: alice() } });
    assert.equal(res.status, 200);
    const { client, artist } = res.json.parties;
    assert.deepEqual(client, { id: IDS.aliceClient, username: dbState.users.get(IDS.aliceClient).username, displayName: dbState.users.get(IDS.aliceClient).display_name, hasArtistProfile: false });
    assert.equal(artist.id, IDS.bobArtist);
    assert.equal(artist.hasArtistProfile, true);
    assert.doesNotMatch(JSON.stringify(res.json.parties), /@crabink\.test|password|hash/i);
    const lookup = recordedQueries.find((q) => /has_artist_profile/.test(q.text));
    assert.deepEqual([...lookup.values[0]].sort(), [IDS.aliceClient, IDS.bobArtist].sort(), 'only this order\'s two parties are looked up');

    recordedQueries.length = 0;
    const denied = await sendRequest(app, { method: 'GET', url: `/api/orders/${IDS.order1}`, headers: { cookie: mallory() } });
    assert.ok([403, 404].includes(denied.status));
    assert.equal(denied.json.parties, undefined);
    assert.equal(recordedQueries.some((q) => /has_artist_profile/.test(q.text)), false, 'no name lookup for outsiders');
  });
});

// ===========================================================================
// 10. Crab Court: admin queue, refunds by payment method, delete lock, asset gate
// ===========================================================================
describe('10. Dispute Refunds, Admin Queue, Delete Lock & COMPLETED-only Assets', () => {
  const alice = () => makeCookieHeader(IDS.aliceClient);
  const bob = () => makeCookieHeader(IDS.bobArtist);
  const admin = () => makeCookieHeader(IDS.malloryAttacker);
  const NOTES = 'The artist stopped answering; refunding the commissioner.';
  const resolve = (cookie, body) => sendRequest(app, { method: 'PATCH', url: `/api/orders/${IDS.order1}/dispute`, headers: { cookie }, body });

  /** order1 disputed by Alice after paying the deposit with `method`; Bob was paid out. */
  function disputedOrder(method, { artistBalance = 6000 } = {}) {
    const order = dbState.orders.get(IDS.order1);
    Object.assign(order, { status: 'DISPUTED', final_paid: false, final_paid_at: null });
    const at = new Date('2026-11-25T12:00:00.000Z');
    dbState.disputes.push({
      id: IDS.dispute1, order_id: IDS.order1, opened_by_user_id: IDS.aliceClient, reason_code: 'UNRESPONSIVE_PARTY',
      details: 'No updates for three weeks after the deposit.', resolution_status: 'OPEN', resolution_notes: null,
      resolved_by_admin_id: null, resolved_at: null, created_at: at, updated_at: at,
    });
    const base = { stage: 'DEPOSIT', amount_cents: order.deposit_amount_cents, order_id: IDS.order1, payment_reference: 'CRAB-DEMO-DEP-0001', created_at: at };
    dbState.ledger.push({ ...base, id: 'p-dep', user_id: IDS.aliceClient, kind: 'PAYMENT', method });
    dbState.ledger.push({ ...base, id: 'o-dep', user_id: IDS.bobArtist, kind: 'PAYOUT', method: null });
    dbState.wallets.set(IDS.aliceClient, 0);
    dbState.wallets.set(IDS.bobArtist, artistBalance);
    dbState.users.get(IDS.malloryAttacker).role = 'ADMIN';
  }

  it('admin queue: 401 without a session, 403 for non-admins; ADMIN sees parties, payments and refund preview, never emails', async () => {
    disputedOrder('CARD');
    dbState.users.get(IDS.malloryAttacker).role = 'BOTH';
    assert.equal((await sendRequest(app, { method: 'GET', url: '/api/admin/disputes' })).status, 401);
    for (const cookie of [alice(), bob(), admin()]) {
      assert.equal((await sendRequest(app, { method: 'GET', url: '/api/admin/disputes', headers: { cookie } })).status, 403);
    }
    assert.equal(recordedQueries.some((q) => /^WITH active AS/i.test(q.text)), false, 'non-admins never reach the query');

    dbState.users.get(IDS.malloryAttacker).role = 'ADMIN';
    for (const url of ['/api/admin/disputes?status=RESOLVED_REFUND', '/api/admin/disputes?status[$ne]=OPEN', '/api/admin/disputes?limit=0']) {
      assert.equal((await sendRequest(app, { method: 'GET', url, headers: { cookie: admin() } })).status, 422, url);
    }
    const res = await sendRequest(app, { method: 'GET', url: '/api/admin/disputes', headers: { cookie: admin() } });
    assert.equal(res.status, 200);
    assert.equal(res.json.pagination.totalItems, 1);
    const [item] = res.json.items;
    assert.equal(item.dispute.id, IDS.dispute1);
    assert.equal(item.order.pieceTitle, 'Full-Body Watercolor');
    assert.deepEqual([item.parties.client.displayName, item.parties.artist.displayName], ['Alice Client', 'Bob Artist']);
    assert.deepEqual(item.payments.map((p) => [p.stage, p.method, p.amountCents]), [['DEPOSIT', 'CARD', 6000]]);
    assert.deepEqual(item.refundPreview, {
      full: [{ stage: 'DEPOSIT', amountCents: 6000, destination: 'CARD' }],
      partial: [{ stage: 'DEPOSIT', amountCents: 3000, destination: 'CARD' }],
    });
    assert.equal(JSON.stringify(res.json).includes('@crabink.test'), false, 'no email addresses');
  });

  it('RESOLVED_REFUND of an account-funds payment: back to the buyer balance, taken from the artist, REFUND on both ledgers', async () => {
    disputedOrder('ACCOUNT_FUNDS');
    const res = await resolve(admin(), { resolutionStatus: 'RESOLVED_REFUND', resolutionNotes: NOTES });
    assert.equal(res.status, 200);
    assert.equal(res.json.order.status, 'CANCELLED');
    assert.deepEqual(res.json.refunds, [{ stage: 'DEPOSIT', amountCents: 6000, destination: 'ACCOUNT_FUNDS' }]);
    assert.equal(dbState.wallets.get(IDS.aliceClient), 6000, 'credited back to the CrabInk balance');
    assert.equal(dbState.wallets.get(IDS.bobArtist), 0, 'taken back from the artist');

    const mine = await sendRequest(app, { method: 'GET', url: '/api/wallet/transactions?kind=REFUND', headers: { cookie: alice() } });
    assert.deepEqual(mine.json.items.map((t) => [t.kind, t.method, t.amountCents, t.balanceChangeCents]),
      [['REFUND', 'ACCOUNT_FUNDS', 6000, 6000]]);
    const theirs = await sendRequest(app, { method: 'GET', url: '/api/wallet/transactions?kind=REFUND', headers: { cookie: bob() } });
    assert.deepEqual(theirs.json.items.map((t) => [t.method, t.balanceChangeCents]), [[null, -6000]]);
    const lock = recordedQueries.findIndex((q) => /^SELECT user_id FROM user_wallets WHERE user_id = ANY.*FOR UPDATE$/i.test(q.text));
    const debit = recordedQueries.findIndex((q) => /^UPDATE user_wallets SET balance_cents = balance_cents - \$2/i.test(q.text));
    assert.ok(lock >= 0 && lock < debit, 'both wallets are locked before the debit');
  });

  it('card payments are refunded to the card (buyer balance unchanged); RESOLVED_PARTIAL_REFUND returns half', async () => {
    disputedOrder('CARD');
    const res = await resolve(admin(), { resolutionStatus: 'RESOLVED_PARTIAL_REFUND', resolutionNotes: NOTES });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.refunds, [{ stage: 'DEPOSIT', amountCents: 3000, destination: 'CARD' }]);
    assert.equal(dbState.wallets.get(IDS.aliceClient), 0, 'a card refund never lands in the in-app balance');
    assert.equal(dbState.wallets.get(IDS.bobArtist), 3000);
    const mine = await sendRequest(app, { method: 'GET', url: '/api/wallet/transactions?kind=REFUND', headers: { cookie: alice() } });
    assert.deepEqual(mine.json.items.map((t) => [t.method, t.amountCents, t.balanceChangeCents]), [['CARD', 3000, 0]]);
  });

  it('an artist balance that no longer covers the refund: 409 INSUFFICIENT_FUNDS and nothing changes', async () => {
    disputedOrder('ACCOUNT_FUNDS', { artistBalance: 1000 });
    const res = await resolve(admin(), { resolutionStatus: 'RESOLVED_REFUND', resolutionNotes: NOTES });
    assert.equal(res.status, 409);
    assert.equal(res.json.error.code, 'INSUFFICIENT_FUNDS');
    assert.equal(dbState.wallets.get(IDS.aliceClient), 0);
    assert.equal(dbState.wallets.get(IDS.bobArtist), 1000);
    assert.equal(dbState.ledger.some((t) => t.kind === 'REFUND'), false);
    assert.equal(dbState.disputes[0].resolution_status, 'OPEN');
    assert.equal(dbState.orders.get(IDS.order1).status, 'DISPUTED');
  });

  it('releasing to the artist or dismissing moves no money', async () => {
    disputedOrder('ACCOUNT_FUNDS');
    const res = await resolve(admin(), { resolutionStatus: 'RESOLVED_RELEASE_TO_ARTIST', resolutionNotes: NOTES });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.refunds, []);
    assert.equal(res.json.order.status, 'AWAITING_FINAL_PAYMENT');
    assert.equal(dbState.wallets.get(IDS.bobArtist), 6000);
    assert.equal(dbState.ledger.some((t) => t.kind === 'REFUND'), false);
  });

  it('a DISPUTED order cannot be deleted (409) by either party, but can be archived', async () => {
    disputedOrder('CARD');
    const url = `/api/orders/${IDS.order1}`;
    for (const cookie of [alice(), bob()]) {
      const res = await sendRequest(app, { method: 'DELETE', url, headers: { cookie } });
      assert.equal(res.status, 409);
      assert.match(res.json.error.message, /Crab Court/);
    }
    assert.equal(dbState.orderStates.size, 0, 'nothing recorded for a refused delete');
    assert.equal((await sendRequest(app, { method: 'PUT', url: `${url}/archive`, headers: { cookie: alice() } })).status, 200);
  });

  it('final asset: only a COMPLETED order unlocks it; final_paid on a DISPUTED/CANCELLED order keeps it hidden from client and admin', async () => {
    const order = dbState.orders.get(IDS.order1);
    dbState.users.get(IDS.malloryAttacker).role = 'ADMIN';
    for (const status of ['DISPUTED', 'CANCELLED']) {
      Object.assign(order, { status, final_paid: true, final_paid_at: new Date() });
      for (const cookie of [alice(), admin()]) {
        const d = await sendRequest(app, { method: 'GET', url: `/api/orders/${IDS.order1}/deliverable`, headers: { cookie } });
        assert.equal(d.status, 200);
        assert.equal(d.json.unlocked, false, status);
        assert.equal(d.json.finalAssetKey, null, status);
        assert.equal(d.json.finalAssetUrl, null, status);
        const strict = await sendRequest(app, { method: 'GET', url: `/api/orders/${IDS.order1}/deliverable?requireUnlocked=true`, headers: { cookie } });
        assert.equal(strict.status, 403, status);
        const o = await sendRequest(app, { method: 'GET', url: `/api/orders/${IDS.order1}`, headers: { cookie } });
        assert.equal(o.json.deliverable.finalAssetKey, null, status);
        assert.equal(JSON.stringify(o.json).includes(SECRET_FINAL_ASSET_KEY), false, status);
      }
      const artist = await sendRequest(app, { method: 'GET', url: `/api/orders/${IDS.order1}/deliverable`, headers: { cookie: bob() } });
      assert.equal(artist.json.finalAssetKey, SECRET_FINAL_ASSET_KEY, 'the artist always sees their own upload');
    }
    order.status = 'COMPLETED';
    const done = await sendRequest(app, { method: 'GET', url: `/api/orders/${IDS.order1}/deliverable`, headers: { cookie: alice() } });
    assert.equal(done.json.unlocked, true);
    assert.equal(done.json.finalAssetKey, SECRET_FINAL_ASSET_KEY);
  });
});

// ===========================================================================
// 11. Change password (PATCH /api/auth/password)
// ===========================================================================
describe('11. Change Password', () => {
  // The strict credential throttle is shared with sign-in and keyed by IP: start each test fresh.
  beforeEach(() => authLimiter.resetKey('127.0.0.1'));
  after(() => authLimiter.resetKey('127.0.0.1'));
  const CURRENT = 'CorrectHorseBatteryStaple123!';
  const change = (userId, body) => sendRequest(app, {
    method: 'PATCH',
    url: '/api/auth/password',
    headers: { cookie: makeCookieHeader(userId) },
    body,
  });
  const login = (password) => sendRequest(app, {
    method: 'POST',
    url: '/api/auth/login',
    body: { email: 'alice@crabink.test', password },
  });

  it('refuses short, over-72-byte, unchanged or unexpected input with 422, before any database access', async () => {
    recordedQueries.length = 0;
    for (const body of [
      {},
      { currentPassword: CURRENT },
      { currentPassword: CURRENT, newPassword: 'short-pass' },
      { currentPassword: CURRENT, newPassword: 'a'.repeat(73) }, // 73 bytes
      { currentPassword: CURRENT, newPassword: 'é'.repeat(37) }, // 37 characters, 74 bytes
      { currentPassword: CURRENT, newPassword: 12345678901234 },
      { currentPassword: CURRENT, newPassword: 'A-brand-new-passphrase!', userId: IDS.bobArtist },
      { currentPassword: { $ne: '' }, newPassword: 'A-brand-new-passphrase!' },
    ]) {
      const res = await change(IDS.aliceClient, body);
      assert.equal(res.status, 422, JSON.stringify(body));
    }
    const same = await change(IDS.aliceClient, { currentPassword: CURRENT, newPassword: CURRENT });
    assert.equal(same.status, 422);
    assert.equal(same.json.error.details[0].field, 'newPassword');
    assert.equal(recordedQueries.some((q) => /password_hash/i.test(q.text)), false, 'nothing read or written');
  });

  it('a wrong current password: 401 INVALID_CURRENT_PASSWORD, the hash is unchanged and the session still works', async () => {
    const before = dbState.users.get(IDS.aliceClient).password_hash;
    const res = await change(IDS.aliceClient, { currentPassword: 'NotTheRightPassword1!', newPassword: 'A-brand-new-passphrase!' });
    assert.equal(res.status, 401);
    assert.equal(res.json.error.code, 'INVALID_CURRENT_PASSWORD');
    assert.equal(res.headers['set-cookie'], undefined, 'the session cookie is not cleared');
    assert.equal(dbState.users.get(IDS.aliceClient).password_hash, before);
    const me = await sendRequest(app, { method: 'GET', url: '/api/auth/me', headers: { cookie: makeCookieHeader(IDS.aliceClient) } });
    assert.equal(me.status, 200);
  });

  it('changes only the caller\'s own hash (bcrypt cost >= 12, parameterized), keeps the session, and the new password signs in', async () => {
    const bobBefore = dbState.users.get(IDS.bobArtist).password_hash;
    const next = `${'n'.repeat(70)}!1`; // exactly 72 bytes
    const res = await change(IDS.aliceClient, { currentPassword: CURRENT, newPassword: next });
    assert.equal(res.status, 204, res.text);
    assert.equal(res.headers['set-cookie'], undefined, 'the session cookie is left as it is');

    const hash = dbState.users.get(IDS.aliceClient).password_hash;
    assert.match(hash, /^\$2[aby]\$(1[2-9]|[2-9][0-9])\$/);
    assert.notEqual(hash, alicePasswordHash);
    assert.equal(dbState.users.get(IDS.bobArtist).password_hash, bobBefore, 'no other row changes');
    const update = recordedQueries.find((q) => /^UPDATE users SET password_hash/i.test(q.text));
    assert.deepEqual(update.values, [IDS.aliceClient, hash], 'id from the session, bound as $1');

    assert.equal((await login(next)).status, 200);
    assert.equal((await login(CURRENT)).status, 401, 'the old password no longer works');
    const me = await sendRequest(app, { method: 'GET', url: '/api/auth/me', headers: { cookie: makeCookieHeader(IDS.aliceClient) } });
    assert.equal(me.status, 200, 'the existing session keeps working');
  });

  it('guessing the current password is throttled like sign-in: 429 after 10 wrong tries', async () => {
    const statuses = [];
    for (let i = 0; i < 11; i += 1) {
      statuses.push((await change(IDS.aliceClient, { currentPassword: `Wrong-guess-${i}-password`, newPassword: 'A-brand-new-passphrase!' })).status);
    }
    assert.deepEqual(statuses, [...Array(10).fill(401), 429]);
    assert.equal((await change(IDS.aliceClient, { currentPassword: CURRENT, newPassword: 'A-brand-new-passphrase!' })).status, 429, 'even the right password waits');
  });
});
