/**
 * CrabInk Commission Orders Service.
 *
 * Constitution Rules 2 & 3:
 *   - Routes run `requireAuth` + `requireOrderParticipant` before these are
 *     called. Reads re-authorize in the service (`authorizeOrderRead`: client,
 *     artist, or ADMIN); every state change re-verifies participation inside
 *     its transaction with a `FOR UPDATE` row lock (`loadOrderForParticipant`).
 *   - Every SQL statement is a static string with bound parameters — optional
 *     filters use `($n IS NULL OR ...)`; no SQL text is ever assembled.
 *
 * Contract terms are snapshotted from the tier at booking time (price, 50/50
 * split, turnaround, update interval, max revisions), so later tier edits never
 * alter existing orders.
 *
 * Rolling WIP window: `next_update_due_at` is always
 *   LEAST(NOW() + update_interval_days, target_completion_at)
 * so the update cadence can never push a deadline past the completion date.
 */

import { query, withTransaction } from '../config/postgres.js';
import { authorizeOrderRead, loadOrderForParticipant } from '../middleware/bola.js';
import { conflict, forbidden, notFound } from '../middleware/errorHandler.js';
import { buildPagination, serializeDeliverable, serializeOrder } from './serializers.js';

const CLIENT_ROLES = new Set(['CLIENT', 'BOTH']);
const CANCELLABLE_STATUSES = new Set(['PENDING_DEPOSIT', 'SKETCH_REVIEW', 'IN_PROGRESS']);
const VIEWER_ROLES = new Set(['client', 'artist', 'admin']);

// ---------------------------------------------------------------------------
// GET /api/orders
// ---------------------------------------------------------------------------

const LIST_ORDERS_SQL = `
WITH matches AS (
  SELECT id, client_id, artist_id, tier_id, brief_summary,
         agreed_price_cents, deposit_amount_cents, final_amount_cents,
         estimated_turnaround_days, update_interval_days, max_revisions_allowed,
         status, deposit_paid, deposit_paid_at, final_paid, final_paid_at,
         sketch_approved, sketch_approved_at, revisions_used,
         next_update_due_at, target_completion_at, created_at, updated_at
    FROM commission_orders
   WHERE (
           ($2::text = 'client' AND client_id = $1::uuid)
        OR ($2::text = 'artist' AND artist_id = $1::uuid)
        OR ($2::text = 'all'    AND (client_id = $1::uuid OR artist_id = $1::uuid))
         )
     AND ($3::varchar IS NULL OR status = $3::varchar)
)
SELECT (SELECT COUNT(*)::int FROM matches) AS total_items,
       COALESCE((
         SELECT json_agg(p ORDER BY p.created_at DESC, p.id)
           FROM (SELECT * FROM matches
                  ORDER BY created_at DESC, id
                  LIMIT $4::int OFFSET $5::int) p
       ), '[]'::json) AS items`;

export async function listOrders(userId, { role = 'all', status, page = 1, limit = 20 }) {
  const { rows } = await query(LIST_ORDERS_SQL, [
    userId,
    role,
    status ?? null,
    limit,
    (page - 1) * limit,
  ]);
  return {
    items: (rows[0]?.items ?? []).map(serializeOrder),
    pagination: buildPagination(page, limit, rows[0]?.total_items ?? 0),
  };
}

// ---------------------------------------------------------------------------
// POST /api/orders
// ---------------------------------------------------------------------------

/**
 * Creates the order in PENDING_DEPOSIT. The tier and artist profile rows are
 * share-locked so a concurrent tier PATCH can't change terms mid-snapshot, and
 * the snapshot itself is taken by INSERT ... SELECT from the locked tier row.
 * Split: deposit = floor(price / 2), final = remainder (exactly 50/50 for even
 * prices; the odd cent goes to the final payment).
 */
export async function createOrder(clientId, { tierId, briefSummary }) {
  return withTransaction(async (tx) => {
    const userResult = await tx.query(
      'SELECT role, is_active FROM users WHERE id = $1',
      [clientId],
    );
    const user = userResult.rows[0];
    if (!user?.is_active || !CLIENT_ROLES.has(user.role)) {
      throw forbidden('A CLIENT or BOTH role is required to place commission orders.');
    }

    const tierResult = await tx.query(
      `SELECT ct.id, ct.artist_id, ct.is_active,
              ap.accepting_commissions, u.is_active AS artist_active
         FROM commission_tiers ct
         JOIN artist_profiles ap ON ap.user_id = ct.artist_id
         JOIN users u ON u.id = ap.user_id
        WHERE ct.id = $1
          FOR SHARE OF ct, ap`,
      [tierId],
    );
    const tier = tierResult.rows[0];
    if (!tier) throw notFound('Commission tier not found.');
    if (!tier.is_active || !tier.artist_active || !tier.accepting_commissions) {
      throw conflict('This commission tier is not currently accepting orders.');
    }
    if (tier.artist_id === clientId) {
      throw conflict('You cannot commission yourself.');
    }

    const { rows } = await tx.query(
      `INSERT INTO commission_orders (
         client_id, artist_id, tier_id, brief_summary,
         agreed_price_cents, deposit_amount_cents, final_amount_cents,
         estimated_turnaround_days, update_interval_days, max_revisions_allowed,
         status
       )
       SELECT $1, ct.artist_id, ct.id, $3,
              ct.base_price_cents,
              ct.base_price_cents / 2,
              ct.base_price_cents - (ct.base_price_cents / 2),
              ct.estimated_turnaround_days, ct.update_interval_days, ct.max_revisions,
              'PENDING_DEPOSIT'
         FROM commission_tiers ct
        WHERE ct.id = $2
       RETURNING id, client_id, artist_id, tier_id, brief_summary,
                 agreed_price_cents, deposit_amount_cents, final_amount_cents,
                 estimated_turnaround_days, update_interval_days, max_revisions_allowed,
                 status, deposit_paid, deposit_paid_at, final_paid, final_paid_at,
                 sketch_approved, sketch_approved_at, revisions_used,
                 next_update_due_at, target_completion_at, created_at, updated_at`,
      [clientId, tierId, briefSummary.trim()],
    );
    return serializeOrder(rows[0]);
  });
}

// ---------------------------------------------------------------------------
// GET /api/orders/{id}
// ---------------------------------------------------------------------------

/**
 * @param {string} orderId
 * @param {{ id: string, role: string }} viewer  req.user
 *
 * Defense in depth: authorization is re-derived here from the order row
 * (client_id / artist_id, or role ADMIN) instead of trusting the route guard.
 *
 * Only the artist reads the raw deliverable. Clients AND admins read it through
 * `v_client_order_deliverables`, which NULLs `final_asset_key` /
 * `final_file_sha256` in the database until `final_paid = TRUE`; the
 * serializer gates them again.
 */
export async function getOrderById(orderId, viewer) {
  const { viewerRole } = await authorizeOrderRead({ query }, orderId, viewer);
  if (!VIEWER_ROLES.has(viewerRole)) throw forbidden(); // fail closed

  const deliverableQuery = viewerRole === 'artist'
    ? query(
      `SELECT id, order_id, uploaded_by_artist_id, watermark_preview_url,
              final_asset_key, final_file_sha256, released_at, created_at, updated_at
         FROM order_deliverables
        WHERE order_id = $1`,
      [orderId],
    )
    : query(
      `SELECT id, order_id, uploaded_by_artist_id, watermark_preview_url,
              final_asset_key, final_file_sha256, released_at, created_at, updated_at
         FROM v_client_order_deliverables
        WHERE order_id = $1`,
      [orderId],
    );

  const [orderResult, deliverableResult, statsResult] = await Promise.all([
    query(
      `SELECT id, client_id, artist_id, tier_id, brief_summary,
              agreed_price_cents, deposit_amount_cents, final_amount_cents,
              estimated_turnaround_days, update_interval_days, max_revisions_allowed,
              status, deposit_paid, deposit_paid_at, final_paid, final_paid_at,
              sketch_approved, sketch_approved_at, revisions_used,
              next_update_due_at, target_completion_at, created_at, updated_at
         FROM commission_orders
        WHERE id = $1`,
      [orderId],
    ),
    deliverableQuery,
    query(
      `SELECT (SELECT COUNT(*)::int FROM order_updates WHERE order_id = $1) AS updates_count,
              EXISTS (SELECT 1 FROM disputes
                       WHERE order_id = $1
                         AND resolution_status IN ('OPEN', 'UNDER_REVIEW')) AS has_active_dispute`,
      [orderId],
    ),
  ]);

  const order = orderResult.rows[0];
  if (!order) throw notFound('Commission order not found.');
  const deliverable = deliverableResult.rows[0];

  return {
    ...serializeOrder(order),
    deliverable: deliverable
      ? serializeDeliverable(deliverable, { finalPaid: order.final_paid, viewerRole })
      : null,
    updatesCount: statsResult.rows[0].updates_count,
    hasActiveDispute: statsResult.rows[0].has_active_dispute,
  };
}

// ---------------------------------------------------------------------------
// PATCH /api/orders/{id}
// ---------------------------------------------------------------------------

export async function transitionOrder(orderId, userId, { action }) {
  return withTransaction(async (tx) => {
    const { order, participantRole } = await loadOrderForParticipant(tx, orderId, userId, {
      forUpdate: true,
      as: ['client', 'artist'],
    });

    if (action === 'APPROVE_SKETCH') {
      if (participantRole !== 'client') {
        throw forbidden('Only the order client may approve the sketch.');
      }
      if (order.status !== 'SKETCH_REVIEW' || !order.deposit_paid || order.sketch_approved) {
        throw conflict('Sketch can only be approved while the order is in SKETCH_REVIEW with deposit paid.');
      }
      const { rows } = await tx.query(
        `UPDATE commission_orders
            SET sketch_approved    = TRUE,
                sketch_approved_at = NOW(),
                status             = 'IN_PROGRESS',
                next_update_due_at = LEAST(NOW() + make_interval(days => update_interval_days::int),
                                           target_completion_at)
          WHERE id = $1 AND client_id = $2
          RETURNING id, client_id, artist_id, tier_id, brief_summary,
                    agreed_price_cents, deposit_amount_cents, final_amount_cents,
                    estimated_turnaround_days, update_interval_days, max_revisions_allowed,
                    status, deposit_paid, deposit_paid_at, final_paid, final_paid_at,
                    sketch_approved, sketch_approved_at, revisions_used,
                    next_update_due_at, target_completion_at, created_at, updated_at`,
        [orderId, userId],
      );
      return serializeOrder(rows[0]);
    }

    if (action === 'CANCEL') {
      if (!CANCELLABLE_STATUSES.has(order.status)) {
        throw conflict(`Order cannot be cancelled from status ${order.status}.`);
      }
      const { rows } = await tx.query(
        `UPDATE commission_orders
            SET status = 'CANCELLED',
                next_update_due_at = NULL
          WHERE id = $1 AND (client_id = $2 OR artist_id = $2)
          RETURNING id, client_id, artist_id, tier_id, brief_summary,
                    agreed_price_cents, deposit_amount_cents, final_amount_cents,
                    estimated_turnaround_days, update_interval_days, max_revisions_allowed,
                    status, deposit_paid, deposit_paid_at, final_paid, final_paid_at,
                    sketch_approved, sketch_approved_at, revisions_used,
                    next_update_due_at, target_completion_at, created_at, updated_at`,
        [orderId, userId],
      );
      return serializeOrder(rows[0]);
    }

    throw conflict('Unsupported order transition action.');
  });
}

// ---------------------------------------------------------------------------
// POST /api/orders/{id}/pay-deposit
// ---------------------------------------------------------------------------

/**
 * Locks the order, requires PENDING_DEPOSIT + !deposit_paid, then starts the
 * clock: target_completion_at = NOW() + turnaround, and the first update is due
 * one interval from now (capped at the target). NOW() is fixed for the whole
 * transaction, so both timestamps share the same base.
 *
 * `paymentReference` / `idempotencyKey` are accepted per the contract but the
 * 3NF schema has no column for them yet, so they are not persisted.
 */
export async function payOrderDeposit(orderId, clientId, _payment = {}) {
  return withTransaction(async (tx) => {
    const { order } = await loadOrderForParticipant(tx, orderId, clientId, {
      forUpdate: true,
      as: ['client'],
    });
    if (order.status !== 'PENDING_DEPOSIT' || order.deposit_paid) {
      throw conflict('Deposit can only be paid once while the order is in PENDING_DEPOSIT.');
    }

    const { rows } = await tx.query(
      `UPDATE commission_orders
          SET deposit_paid         = TRUE,
              deposit_paid_at      = NOW(),
              status               = 'SKETCH_REVIEW',
              target_completion_at = NOW() + make_interval(days => estimated_turnaround_days::int),
              next_update_due_at   = LEAST(NOW() + make_interval(days => update_interval_days::int),
                                           NOW() + make_interval(days => estimated_turnaround_days::int))
        WHERE id = $1 AND client_id = $2
        RETURNING id, client_id, artist_id, tier_id, brief_summary,
                  agreed_price_cents, deposit_amount_cents, final_amount_cents,
                  estimated_turnaround_days, update_interval_days, max_revisions_allowed,
                  status, deposit_paid, deposit_paid_at, final_paid, final_paid_at,
                  sketch_approved, sketch_approved_at, revisions_used,
                  next_update_due_at, target_completion_at, created_at, updated_at`,
      [orderId, clientId],
    );
    return serializeOrder(rows[0]);
  });
}
