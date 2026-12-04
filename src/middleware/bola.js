/**
 * CrabInk row-level authorization (BOLA prevention).
 *
 * Constitution Rule 2:
 *   - Every user-owned / order-scoped route runs one of these guards (after
 *     requireAuth) BEFORE any business query or mutation.
 *   - Ownership is always compared against `req.user.id` — never against
 *     `client_id` / `artist_id` / `author_id` / ... from the request body.
 *     `forbidActorFields` rejects such fields outright.
 *
 * Status semantics (per docs/openapi.json): malformed id → 422, row missing →
 * 404, row exists but caller is not owner/participant → 403.
 *
 * TOCTOU: the middleware check is a gate, not a lock. Handlers that mutate
 * order state must re-assert inside their transaction:
 *
 *   await withTransaction(async (tx) => {
 *     const { order } = await loadOrderForParticipant(tx, req.params.id, req.user.id,
 *       { forUpdate: true, as: ['client'] });
 *     ...
 *   });
 */

import { query } from '../config/postgres.js';
import { forbidden, notFound, unauthorized, validationError } from './errorHandler.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PARTICIPANT_ROLES = new Set(['client', 'artist']);

// deleted_for_user: the caller ($2) deleted this order from their account
// (order_user_states). For them it no longer exists: every route answers 404.
const ORDER_ACCESS_SQL = `
  SELECT id, client_id, artist_id, tier_id, status, deposit_paid, final_paid, sketch_approved,
         EXISTS (SELECT 1 FROM order_user_states s
                  WHERE s.order_id = commission_orders.id AND s.user_id = $2 AND s.state = 'DELETED') AS deleted_for_user
    FROM commission_orders
   WHERE id = $1`;
const ORDER_ACCESS_FOR_UPDATE_SQL = `
  SELECT id, client_id, artist_id, tier_id, status, deposit_paid, final_paid, sketch_approved,
         EXISTS (SELECT 1 FROM order_user_states s
                  WHERE s.order_id = commission_orders.id AND s.user_id = $2 AND s.state = 'DELETED') AS deleted_for_user
    FROM commission_orders
   WHERE id = $1
     FOR UPDATE`;

/**
 * Acting-user / ownership fields that must only ever be derived server-side.
 * Both snake_case (DB) and camelCase (API) spellings are covered.
 */
const ACTOR_FIELDS = [
  'client_id', 'clientId',
  'artist_id', 'artistId',
  'author_id', 'authorId',
  'opened_by_user_id', 'openedByUserId',
  'uploaded_by_artist_id', 'uploadedByArtistId',
  'resolved_by_admin_id', 'resolvedByAdminId',
  'user_id', 'userId',
  'owner_id', 'ownerId',
];

function requireUser(req) {
  if (!req.user?.id) throw unauthorized();
  return req.user.id;
}

function readUuidParam(req, param) {
  const value = req.params?.[param];
  if (typeof value !== 'string' || !UUID_REGEX.test(value)) {
    throw validationError([{ field: param, issue: 'Must be a valid UUID' }]);
  }
  return value.toLowerCase();
}

/**
 * Load an order and assert the caller participates in it.
 * Works with the pool (`{ query }` from postgres.js) or a transaction client.
 *
 * @param {{ query: Function }} db
 * @param {string} orderId
 * @param {string} userId
 * @param {{ forUpdate?: boolean, as?: ('client'|'artist')[] }} [options]
 * @returns {Promise<{ order: object, participantRole: 'client'|'artist' }>}
 */
export async function loadOrderForParticipant(db, orderId, userId, options = {}) {
  const { forUpdate = false, as = ['client', 'artist'] } = options;
  if (!UUID_REGEX.test(orderId)) {
    throw validationError([{ field: 'id', issue: 'Must be a valid UUID' }]);
  }
  for (const role of as) {
    if (!PARTICIPANT_ROLES.has(role)) throw new TypeError(`Unknown participant role: ${role}`);
  }

  const { rows } = await db.query(forUpdate ? ORDER_ACCESS_FOR_UPDATE_SQL : ORDER_ACCESS_SQL, [orderId, userId]);
  const order = rows[0];
  if (!order) throw notFound();

  let participantRole = null;
  if (order.client_id === userId) participantRole = 'client';
  else if (order.artist_id === userId) participantRole = 'artist';
  if (participantRole && order.deleted_for_user) throw notFound();

  if (!participantRole || !as.includes(participantRole)) throw forbidden();
  return { order, participantRole };
}

/**
 * Read-only authorization for order-scoped GET endpoints. Per docs/openapi.json
 * these are open to the order's client, its artist, or an `ADMIN`.
 *
 * Participation is decided by matching `client_id` / `artist_id` against the
 * authenticated user's id; only a non-participant whose role (reloaded from the
 * database on every request by requireAuth) is exactly `ADMIN` gets 'admin'.
 * Everyone else — including CLIENT / ARTIST / BOTH non-participants — gets 403.
 *
 * Never use this for mutations: admins have no write access to orders.
 *
 * @param {{ query: Function }} db
 * @param {string} orderId
 * @param {{ id: string, role: string }} user  req.user
 * @returns {Promise<{ order: object, viewerRole: 'client'|'artist'|'admin' }>}
 */
export async function authorizeOrderRead(db, orderId, user) {
  if (!user?.id) throw unauthorized();
  if (typeof orderId !== 'string' || !UUID_REGEX.test(orderId)) {
    throw validationError([{ field: 'id', issue: 'Must be a valid UUID' }]);
  }

  const { rows } = await db.query(ORDER_ACCESS_SQL, [orderId.toLowerCase(), user.id]);
  const order = rows[0];
  if (!order) throw notFound();

  let viewerRole = null;
  if (order.client_id === user.id) viewerRole = 'client';
  else if (order.artist_id === user.id) viewerRole = 'artist';
  else if (user.role === 'ADMIN') viewerRole = 'admin';
  if ((viewerRole === 'client' || viewerRole === 'artist') && order.deleted_for_user) throw notFound();

  if (!viewerRole) throw forbidden();
  return { order, viewerRole };
}

/**
 * Guard for /api/orders/{id}/** routes.
 * Sets req.order (minimal row) and req.orderRole ('client' | 'artist').
 *
 *   router.get('/api/orders/:id', requireAuth, requireOrderParticipant(), handler)
 *   router.post('/api/orders/:id/deliverable', requireAuth, requireOrderParticipant({ as: ['artist'] }), handler)
 *   router.post('/api/orders/:id/pay-deposit', requireAuth, requireOrderParticipant({ as: ['client'] }), handler)
 *
 * `allowAdmin: true` (read-only GET routes ONLY) also admits a non-participant
 * whose role is `ADMIN`, setting req.orderRole = 'admin'. Mutation routes must
 * leave it off so admins keep getting 403 there.
 *
 * @param {{ param?: string, as?: ('client'|'artist')[], allowAdmin?: boolean }} [options]
 */
export function requireOrderParticipant(options = {}) {
  const { param = 'id', as = ['client', 'artist'], allowAdmin = false } = options;
  return async (req, _res, next) => {
    const userId = requireUser(req);
    const orderId = readUuidParam(req, param);
    if (allowAdmin) {
      const { order, viewerRole } = await authorizeOrderRead({ query }, orderId, req.user);
      if (viewerRole !== 'admin' && !as.includes(viewerRole)) throw forbidden();
      req.order = order;
      req.orderRole = viewerRole;
      return next();
    }
    const { order, participantRole } = await loadOrderForParticipant({ query }, orderId, userId, { as });
    req.order = order;
    req.orderRole = participantRole;
    next();
  };
}

/**
 * Guard for routes that modify a commission tier (PATCH /api/tiers/{id}).
 * Sets req.tier.
 */
export function requireTierOwner(options = {}) {
  const { param = 'id' } = options;
  return async (req, _res, next) => {
    const userId = requireUser(req);
    const tierId = readUuidParam(req, param);
    const { rows } = await query(
      'SELECT id, artist_id, is_active FROM commission_tiers WHERE id = $1',
      [tierId],
    );
    const tier = rows[0];
    if (!tier) throw notFound();
    if (tier.artist_id !== userId) throw forbidden();
    req.tier = tier;
    next();
  };
}

/**
 * Guard for resources keyed by the user's own id, e.g. PATCH /api/artists/{id}
 * (artist_profiles.user_id). Existence (404) is left to the handler, which
 * should still scope its UPDATE with `WHERE user_id = $1` using req.user.id.
 */
export function requireSelf(options = {}) {
  const { param = 'id' } = options;
  return (req, _res, next) => {
    const userId = requireUser(req);
    const targetId = readUuidParam(req, param);
    if (targetId !== userId.toLowerCase()) throw forbidden();
    next();
  };
}

/**
 * Reject request bodies that try to supply acting-user / ownership ids.
 * Applied globally in app.js; contract schemas never accept these fields.
 */
export function forbidActorFields(req, _res, next) {
  const body = req.body;
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const offending = ACTOR_FIELDS.filter((f) => Object.hasOwn(body, f));
    if (offending.length) {
      throw validationError(
        offending.map((field) => ({ field, issue: 'Must not be supplied; derived from the authenticated session' })),
      );
    }
  }
  next();
}

/**
 * Loads a saved payment method only if it belongs to `userId`. Ownership is
 * part of the WHERE clause, so another user's method is indistinguishable from
 * a missing one (404) and never leaves the database. FOR SHARE keeps the method
 * from being deleted while the caller's payment transaction uses it.
 */
export async function loadOwnedPaymentMethod(db, methodId, userId) {
  if (!userId) throw unauthorized();
  if (typeof methodId !== 'string' || !UUID_REGEX.test(methodId)) {
    throw validationError([{ field: 'savedPaymentMethodId', issue: 'Must be a valid UUID' }]);
  }
  const { rows } = await db.query(
    `SELECT id, user_id, card_type, brand, last4, exp_month, exp_year, cardholder_name, payment_ref, created_at
       FROM saved_payment_methods
      WHERE id = $1 AND user_id = $2
        FOR SHARE`,
    [methodId.toLowerCase(), userId],
  );
  if (rows.length === 0) throw notFound('Saved payment method not found.');
  return rows[0];
}
