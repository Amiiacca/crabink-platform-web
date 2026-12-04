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
import { buildPagination, serializeDeliverable, serializeOrder, withParties } from './serializers.js';
import { assertUsablePaymentMethod } from './paymentMethodService.js';
import { recordOrderPayment } from './walletService.js';

const CLIENT_ROLES = new Set(['CLIENT', 'BOTH']);
// Cancellation is only possible before money moves; after the deposit, disputes handle it.
const CANCELLABLE_STATUSES = new Set(['PENDING_DEPOSIT']);
const VIEWER_ROLES = new Set(['client', 'artist', 'admin']);
// Archive / delete only once no work or payment is open.
const CLOSED_STATUSES = new Set(['COMPLETED', 'CANCELLED', 'DISPUTED']);

// ---------------------------------------------------------------------------
// GET /api/orders
// ---------------------------------------------------------------------------

const LIST_ORDERS_SQL = `
WITH matches AS (
  SELECT o.id, o.client_id, o.artist_id, o.tier_id, o.brief_summary,
         o.agreed_price_cents, o.deposit_amount_cents, o.final_amount_cents,
         o.estimated_turnaround_days, o.update_interval_days, o.max_revisions_allowed,
         o.status, o.deposit_paid, o.deposit_paid_at, o.final_paid, o.final_paid_at,
         o.sketch_approved, o.sketch_approved_at, o.revisions_used,
         o.next_update_due_at, o.target_completion_at, o.created_at, o.updated_at
    FROM commission_orders o
    LEFT JOIN order_user_states s ON s.order_id = o.id AND s.user_id = $1::uuid
   WHERE (
           ($2::text = 'client' AND o.client_id = $1::uuid)
        OR ($2::text = 'artist' AND o.artist_id = $1::uuid)
        OR ($2::text = 'all'    AND (o.client_id = $1::uuid OR o.artist_id = $1::uuid))
         )
     AND ($3::varchar IS NULL OR o.status = $3::varchar)
     -- Deleted orders never show; archived ones only in the archive view.
     AND s.state IS DISTINCT FROM 'DELETED'
     AND (($6::boolean AND s.state = 'ARCHIVED') OR (NOT $6::boolean AND s.state IS NULL))
)
SELECT (SELECT COUNT(*)::int FROM matches) AS total_items,
       COALESCE((
         SELECT json_agg(p ORDER BY p.created_at DESC, p.id)
           FROM (SELECT * FROM matches
                  ORDER BY created_at DESC, id
                  LIMIT $4::int OFFSET $5::int) p
       ), '[]'::json) AS items`;

/**
 * Public names of both sides of the given orders (never emails). Callers pass
 * only orders the viewer is already authorized to read (row-scoped list, or
 * after authorizeOrderRead), so this never discloses anyone else.
 */
const ORDER_PARTIES_SQL = `
SELECT u.id, u.username, u.display_name,
       (u.is_active AND ap.user_id IS NOT NULL) AS has_artist_profile
  FROM users u
  LEFT JOIN artist_profiles ap ON ap.user_id = u.id
 WHERE u.id = ANY($1::uuid[])`;

/** Adds `parties` (public identity only, never email) to serialized orders. */
export async function addParties(orders) {
  if (orders.length === 0) return orders;
  const ids = [...new Set(orders.flatMap((o) => [o.clientId, o.artistId]))];
  const { rows } = await query(ORDER_PARTIES_SQL, [ids]);
  return withParties(orders, rows);
}

export async function listOrders(userId, { role = 'all', status, archived = false, page = 1, limit = 20 }) {
  const { rows } = await query(LIST_ORDERS_SQL, [
    userId,
    role,
    status ?? null,
    limit,
    (page - 1) * limit,
    archived,
  ]);
  return {
    items: await addParties((rows[0]?.items ?? []).map(serializeOrder)),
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
    // FOR SHARE: a concurrent switch to seller-only (which locks this row FOR
    // UPDATE and checks for open purchases) waits for this order to commit.
    const userResult = await tx.query(
      'SELECT role, is_active FROM users WHERE id = $1 FOR SHARE',
      [clientId],
    );
    const user = userResult.rows[0];
    if (!user?.is_active || !CLIENT_ROLES.has(user.role)) {
      throw forbidden('A CLIENT or BOTH role is required to place commission orders.');
    }

    const tierResult = await tx.query(
      `SELECT ct.id, ct.artist_id, ct.is_active,
              ap.accepting_commissions, ap.commission_cap, u.is_active AS artist_active
         FROM commission_tiers ct
         JOIN artist_profiles ap ON ap.user_id = ct.artist_id
         JOIN users u ON u.id = ap.user_id
        WHERE ct.id = $1
          FOR SHARE OF ct
          FOR UPDATE OF ap`,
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
    // Auto-close limit. The artist row is locked FOR UPDATE above, so concurrent
    // orders for this artist count one at a time and can never overshoot it.
    if (tier.commission_cap !== null && tier.commission_cap !== undefined) {
      const open = await tx.query(
        `SELECT COUNT(*)::int AS open_count
           FROM commission_orders
          WHERE artist_id = $1 AND status NOT IN ('COMPLETED', 'CANCELLED')`,
        [tier.artist_id],
      );
      if (open.rows[0].open_count >= Number(tier.commission_cap)) {
        throw conflict('This artist has reached their limit of open commissions. They reopen automatically when one finishes.');
      }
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
 * `final_file_sha256` in the database until the order is COMPLETED with `final_paid = TRUE`; the
 * serializer gates them again.
 */
export async function getOrderById(orderId, viewer) {
  const { viewerRole } = await authorizeOrderRead({ query }, orderId, viewer);
  if (!VIEWER_ROLES.has(viewerRole)) throw forbidden(); // fail closed

  const deliverableQuery = viewerRole === 'artist'
    ? query(
      `SELECT id, order_id, uploaded_by_artist_id, watermark_preview_url,
              final_asset_key, final_file_sha256, released_at, created_at, updated_at,
              final_asset_url,
              (SELECT json_build_object('mimeType', f.mime_type, 'byteSize', f.byte_size,
                                        'width', f.width, 'height', f.height)
                 FROM order_deliverable_files f
                WHERE f.deliverable_id = order_deliverables.id) AS final_file
         FROM order_deliverables
        WHERE order_id = $1`,
      [orderId],
    )
    : query(
      `SELECT id, order_id, uploaded_by_artist_id, watermark_preview_url,
              final_asset_key, final_file_sha256, released_at, created_at, updated_at,
              final_asset_url, final_file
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
                         AND resolution_status IN ('OPEN', 'UNDER_REVIEW')) AS has_active_dispute,
              EXISTS (SELECT 1 FROM order_user_states
                       WHERE order_id = $1 AND user_id = $2 AND state = 'ARCHIVED') AS archived`,
      [orderId, viewer.id],
    ),
  ]);

  const order = orderResult.rows[0];
  if (!order) throw notFound('Commission order not found.');
  const deliverable = deliverableResult.rows[0];

  const [withNames] = await addParties([serializeOrder(order)]);
  return {
    ...withNames,
    deliverable: deliverable
      ? serializeDeliverable(deliverable, { finalPaid: order.final_paid, orderStatus: order.status, viewerRole })
      : null,
    updatesCount: statsResult.rows[0].updates_count,
    hasActiveDispute: statsResult.rows[0].has_active_dispute,
    archived: viewerRole !== 'admin' && Boolean(statsResult.rows[0].archived),
  };
}

// ---------------------------------------------------------------------------
// PUT / DELETE /api/orders/{id}/archive, DELETE /api/orders/{id}
// ---------------------------------------------------------------------------

function assertClosed(order, verb) {
  if (!CLOSED_STATUSES.has(order.status)) {
    throw conflict(`Only completed, cancelled or disputed orders can be ${verb}. This one is still open.`);
  }
}

/**
 * Archives or restores the order for the calling participant only. The row
 * lock and participant check (403 / 404 when the caller deleted it) run inside
 * the transaction; the other party's view is never touched.
 */
export async function setOrderArchived(orderId, userId, archived) {
  return withTransaction(async (tx) => {
    const { order } = await loadOrderForParticipant(tx, orderId, userId, { forUpdate: true });
    if (archived) {
      assertClosed(order, 'archived');
      await tx.query(
        `INSERT INTO order_user_states (order_id, user_id, state)
         VALUES ($1, $2, 'ARCHIVED')
         ON CONFLICT (order_id, user_id) DO NOTHING`,
        [orderId, userId],
      );
    } else {
      await tx.query(
        "DELETE FROM order_user_states WHERE order_id = $1 AND user_id = $2 AND state = 'ARCHIVED'",
        [orderId, userId],
      );
    }
    return { orderId, archived };
  });
}

/**
 * Deletes the order for the calling participant (permanent for them: every
 * order route then answers 404). When both parties have deleted an order on
 * which no money ever moved, the order itself and its child rows are removed
 * in the same transaction (updates, images, deliverable and files cascade;
 * disputes are removed first). Paid orders stay stored for the other party
 * and for the funds ledger.
 */
export async function deleteOrderForUser(orderId, userId) {
  return withTransaction(async (tx) => {
    const { order } = await loadOrderForParticipant(tx, orderId, userId, { forUpdate: true });
    // An open dispute stays visible to both parties until the Crab Court rules
    // on it: a disputed order can be archived, but not deleted.
    if (order.status === 'DISPUTED') {
      throw conflict('A disputed order can’t be deleted until the Crab Court resolves the dispute. You can archive it instead.');
    }
    assertClosed(order, 'deleted');
    await tx.query(
      `INSERT INTO order_user_states (order_id, user_id, state)
       VALUES ($1, $2, 'DELETED')
       ON CONFLICT (order_id, user_id) DO UPDATE SET state = 'DELETED'`,
      [orderId, userId],
    );

    const { rows } = await tx.query(
      `SELECT (SELECT COUNT(*)::int FROM order_user_states s
                 WHERE s.order_id = o.id AND s.state = 'DELETED'
                   AND s.user_id IN (o.client_id, o.artist_id)) = 2 AS both_deleted,
              EXISTS (SELECT 1 FROM wallet_transactions t WHERE t.order_id = o.id) AS money_moved,
              o.deposit_paid OR o.final_paid AS was_paid
         FROM commission_orders o
        WHERE o.id = $1`,
      [orderId],
    );
    const state = rows[0];
    if (state?.both_deleted && !state.money_moved && !state.was_paid) {
      await tx.query('DELETE FROM disputes WHERE order_id = $1', [orderId]);
      await tx.query('DELETE FROM commission_orders WHERE id = $1', [orderId]);
    }
  });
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
      const sketch = await tx.query(
        `SELECT EXISTS (
           SELECT 1 FROM order_updates WHERE order_id = $1 AND update_type = 'SKETCH'
         ) AS has_sketch`,
        [orderId],
      );
      if (!sketch.rows[0].has_sketch) {
        throw conflict('The artist has not posted a SKETCH update for this order yet.');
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
      if (order.deposit_paid) {
        throw conflict('The deposit has already been paid; open a dispute so an admin can resolve the deposit instead of cancelling.');
      }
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
 * Money moves in the same transaction (walletService.recordOrderPayment):
 * with ACCOUNT_FUNDS the client's balance is debited (409 INSUFFICIENT_FUNDS
 * rolls everything back), and the artist is always credited, with a ledger
 * entry for each. `idempotencyKey` is accepted per the contract, not stored.
 *
 * @param {{ source?: 'CARD'|'ACCOUNT_FUNDS', paymentReference?: string, savedPaymentMethodId?: string }} payment
 */
export async function payOrderDeposit(orderId, clientId, payment = {}) {
  return withTransaction(async (tx) => {
    const { order } = await loadOrderForParticipant(tx, orderId, clientId, {
      forUpdate: true,
      as: ['client'],
    });
    if (order.status !== 'PENDING_DEPOSIT' || order.deposit_paid) {
      throw conflict('Deposit can only be paid once while the order is in PENDING_DEPOSIT.');
    }

    // Sketch-first: the client sees the artist's initial sketch before paying.
    const sketch = await tx.query(
      `SELECT EXISTS (
         SELECT 1 FROM order_updates WHERE order_id = $1 AND update_type = 'SKETCH'
       ) AS has_sketch`,
      [orderId],
    );
    if (!sketch.rows[0].has_sketch) {
      throw conflict('The deposit opens once the artist has posted the initial sketch.');
    }

    // Paying with a saved card: it must be the payer's own and still valid.
    const source = payment.source === 'ACCOUNT_FUNDS' ? 'ACCOUNT_FUNDS' : 'CARD';
    if (source === 'CARD' && payment.savedPaymentMethodId) {
      await assertUsablePaymentMethod(tx, payment.savedPaymentMethodId, clientId);
    }

    const { rows } = await tx.query(
      `UPDATE commission_orders
          SET deposit_paid         = TRUE,
              deposit_paid_at      = NOW(),
              -- Paying the deposit accepts the sketch the client has already seen.
              sketch_approved      = TRUE,
              sketch_approved_at   = NOW(),
              status               = 'IN_PROGRESS',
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
    const paid = rows[0];
    await recordOrderPayment(tx, {
      orderId,
      clientId,
      artistId: paid.artist_id,
      stage: 'DEPOSIT',
      amountCents: Number(paid.deposit_amount_cents),
      source,
      paymentReference: payment.paymentReference ?? null,
    });
    return serializeOrder(paid);
  });
}
