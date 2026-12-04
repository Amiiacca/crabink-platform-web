/**
 * CrabInk Order Disputes Service.
 *
 * Static, parameterized SQL only. Opening a dispute locks the order, requires
 * no active dispute (also enforced by uq_disputes_one_active_per_order), and
 * moves the order to DISPUTED in the same transaction. Resolution is ADMIN-only
 * and moves the order out of DISPUTED in a single transaction.
 */

import { query, withTransaction } from '../config/postgres.js';
import { authorizeOrderRead, loadOrderForParticipant } from '../middleware/bola.js';
import { HttpError, conflict, forbidden, notFound, validationError } from '../middleware/errorHandler.js';
import { addParties } from './orderService.js';
import { buildPagination, serializeDispute, serializeOrder, toIso } from './serializers.js';

// COMPLETED orders already released the final asset; they cannot be frozen
// retroactively. DISPUTED orders already have an active dispute.
const NON_DISPUTABLE_STATUSES = new Set(['PENDING_DEPOSIT', 'COMPLETED', 'CANCELLED', 'DISPUTED']);
const CLOSING_RESOLUTIONS = new Set(['RESOLVED_REFUND', 'RESOLVED_PARTIAL_REFUND']);
const RESUMING_RESOLUTIONS = new Set(['RESOLVED_RELEASE_TO_ARTIST', 'DISMISSED']);
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * GET /api/orders/{id}/dispute
 * Defense in depth: re-authorizes the viewer (order client / artist, or ADMIN)
 * against the order row before reading, independent of the route guard.
 *
 * @param {string} orderId
 * @param {{ id: string, role: string }} viewer  req.user
 */
export async function getOrderDisputes(orderId, viewer) {
  await authorizeOrderRead({ query }, orderId, viewer);
  const { rows } = await query(
    `SELECT id, order_id, opened_by_user_id, reason_code, details,
            resolution_status, resolution_notes, resolved_by_admin_id,
            resolved_at, created_at, updated_at
       FROM disputes
      WHERE order_id = $1
      ORDER BY created_at DESC`,
    [orderId],
  );

  return {
    orderId,
    items: rows.map(serializeDispute),
  };
}

export async function openOrderDispute(orderId, userId, { reasonCode, details }) {
  return withTransaction(async (tx) => {
    const { order } = await loadOrderForParticipant(tx, orderId, userId, {
      forUpdate: true,
      as: ['client', 'artist'],
    });

    if (NON_DISPUTABLE_STATUSES.has(order.status)) {
      throw conflict(`A dispute cannot be opened while the order is in status ${order.status}.`);
    }

    const activeCheck = await tx.query(
      `SELECT id
         FROM disputes
        WHERE order_id = $1 AND resolution_status IN ('OPEN', 'UNDER_REVIEW')`,
      [orderId],
    );
    if (activeCheck.rows.length > 0) {
      throw conflict('An active dispute already exists for this order.');
    }

    const { rows } = await tx.query(
      `INSERT INTO disputes (order_id, opened_by_user_id, reason_code, details, resolution_status)
       VALUES ($1, $2, $3, $4, 'OPEN')
       RETURNING id, order_id, opened_by_user_id, reason_code, details,
                 resolution_status, resolution_notes, resolved_by_admin_id,
                 resolved_at, created_at, updated_at`,
      [orderId, userId, reasonCode, details.trim()],
    );

    await tx.query(
      `UPDATE commission_orders
          SET status = 'DISPUTED',
              next_update_due_at = NULL
        WHERE id = $1 AND (client_id = $2 OR artist_id = $2)`,
      [orderId, userId],
    );

    return serializeDispute(rows[0]);
  });
}

// ---------------------------------------------------------------------------
// Refunds (RESOLVED_REFUND / RESOLVED_PARTIAL_REFUND)
// ---------------------------------------------------------------------------

/** The client's paid stages, from the ledger (how each was paid lives only there). */
const ORDER_PAYMENTS_SQL = `
SELECT stage, method, amount_cents, created_at
  FROM wallet_transactions
 WHERE order_id = $1 AND user_id = $2 AND kind = 'PAYMENT'
 ORDER BY CASE stage WHEN 'DEPOSIT' THEN 0 ELSE 1 END`;

/**
 * What a resolution returns to the buyer, one entry per paid stage, each going
 * back the way it was paid. Full refund: every paid stage in full. Partial
 * refund (split): half of every paid stage, rounded down to the cent. Pure, so
 * the admin queue's preview and the resolution itself can never disagree.
 *
 * @param {string} resolution
 * @param {{ stage: string, method: string, amountCents: number }[]} payments
 * @returns {{ stage: string, amountCents: number, destination: string }[]}
 */
export function refundPlan(resolution, payments) {
  if (!CLOSING_RESOLUTIONS.has(resolution)) return [];
  return payments
    .map((p) => ({
      stage: p.stage,
      amountCents: resolution === 'RESOLVED_REFUND' ? p.amountCents : Math.floor(p.amountCents / 2),
      destination: p.method,
    }))
    .filter((r) => r.amountCents > 0);
}

const paymentsFromRows = (rows) => rows.map((r) => ({
  stage: r.stage,
  method: r.method,
  amountCents: Number(r.amount_cents),
  paidAt: toIso(r.created_at),
}));

const dollars = (cents) => `$${(Number(cents) / 100).toFixed(2)}`;

/**
 * Moves the refund inside the resolution's transaction. Both wallet rows are
 * locked FOR UPDATE in user-id order (the same order as order payments, so the
 * two can never deadlock). The artist is debited with a guarded UPDATE, so a
 * balance that no longer covers the refund rolls everything back (409). Card
 * stages are recorded as refunded to the card and leave the buyer's in-app
 * balance unchanged; account-funds stages are credited back to it.
 */
async function applyRefunds(tx, order, refunds, reference) {
  const total = refunds.reduce((sum, r) => sum + r.amountCents, 0);
  const toBalance = refunds
    .filter((r) => r.destination === 'ACCOUNT_FUNDS')
    .reduce((sum, r) => sum + r.amountCents, 0);

  await tx.query(
    'INSERT INTO user_wallets (user_id) VALUES ($1), ($2) ON CONFLICT (user_id) DO NOTHING',
    [order.client_id, order.artist_id],
  );
  await tx.query(
    'SELECT user_id FROM user_wallets WHERE user_id = ANY($1::uuid[]) ORDER BY user_id FOR UPDATE',
    [[order.client_id, order.artist_id]],
  );

  const debit = await tx.query(
    `UPDATE user_wallets
        SET balance_cents = balance_cents - $2
      WHERE user_id = $1 AND balance_cents >= $2
      RETURNING balance_cents`,
    [order.artist_id, total],
  );
  if (debit.rows.length === 0) {
    throw new HttpError(
      409,
      'INSUFFICIENT_FUNDS',
      `The artist's balance no longer covers this ${dollars(total)} refund, so nothing was changed. Choose another outcome or a smaller refund.`,
      [{ field: 'resolutionStatus', issue: 'The artist balance is lower than the refund' }],
    );
  }
  if (toBalance > 0) {
    await tx.query(
      'UPDATE user_wallets SET balance_cents = balance_cents + $2 WHERE user_id = $1',
      [order.client_id, toBalance],
    );
  }

  for (const r of refunds) {
    // Buyer: method = where it went. Artist: method NULL = taken back (see migration 007).
    await tx.query(
      `INSERT INTO wallet_transactions (user_id, kind, stage, method, amount_cents, order_id, payment_reference)
       VALUES ($1, 'REFUND', $3, $4, $5, $6, $7),
              ($2, 'REFUND', $3, NULL, $5, $6, $7)`,
      [order.client_id, order.artist_id, r.stage, r.destination, r.amountCents, order.id, reference],
    );
  }
}

/**
 * Order status after a terminal resolution. Refund outcomes close the order;
 * artist-favoring / dismissed outcomes resume it from its payment and milestone
 * flags (the schema keeps no pre-dispute status, and the flags are authoritative).
 */
function nextOrderStatus(resolution, order, hasDeliverable) {
  if (CLOSING_RESOLUTIONS.has(resolution)) return 'CANCELLED';
  if (order.final_paid) return 'COMPLETED';
  if (hasDeliverable) return 'AWAITING_FINAL_PAYMENT';
  if (order.sketch_approved) return 'IN_PROGRESS';
  return 'SKETCH_REVIEW';
}

/**
 * PATCH /api/orders/{id}/dispute (ADMIN only).
 *
 * The route requires role ADMIN; this re-verifies it from the database inside
 * the transaction and refuses admins who participate in the order.
 *
 * @param {string} orderId
 * @param {{ id: string }} admin  req.user
 * @param {{ resolutionStatus: string, resolutionNotes?: string }} body
 */
export async function resolveOrderDispute(orderId, admin, { resolutionStatus, resolutionNotes }) {
  if (typeof orderId !== 'string' || !UUID_REGEX.test(orderId)) {
    throw validationError([{ field: 'id', issue: 'Must be a valid UUID' }]);
  }
  const id = orderId.toLowerCase();
  const notes = typeof resolutionNotes === 'string' ? resolutionNotes.trim() : null;

  return withTransaction(async (tx) => {
    const actor = await tx.query(
      'SELECT role, is_active FROM users WHERE id = $1 FOR SHARE',
      [admin.id],
    );
    if (actor.rows[0]?.role !== 'ADMIN' || !actor.rows[0]?.is_active) {
      throw forbidden('Only an administrator may resolve disputes.');
    }

    const orderResult = await tx.query(
      `SELECT id, client_id, artist_id, status, deposit_paid, sketch_approved, final_paid
         FROM commission_orders
        WHERE id = $1
          FOR UPDATE`,
      [id],
    );
    const order = orderResult.rows[0];
    if (!order) throw notFound('Commission order not found.');
    if (order.client_id === admin.id || order.artist_id === admin.id) {
      throw forbidden('Administrators cannot resolve disputes on their own orders.');
    }
    if (order.status !== 'DISPUTED') {
      throw conflict(`Order is not disputed (status ${order.status}).`);
    }

    const disputeResult = await tx.query(
      `SELECT id, resolution_status
         FROM disputes
        WHERE order_id = $1 AND resolution_status IN ('OPEN', 'UNDER_REVIEW')
          FOR UPDATE`,
      [id],
    );
    const active = disputeResult.rows[0];
    if (!active) throw conflict('This order has no active dispute.');

    if (resolutionStatus === 'UNDER_REVIEW') {
      if (active.resolution_status !== 'OPEN') {
        throw conflict('Only an OPEN dispute can be moved to UNDER_REVIEW.');
      }
      const reviewed = await tx.query(
        `UPDATE disputes
            SET resolution_status = 'UNDER_REVIEW',
                resolution_notes  = COALESCE($2::text, resolution_notes)
          WHERE id = $1
          RETURNING id, order_id, opened_by_user_id, reason_code, details,
                    resolution_status, resolution_notes, resolved_by_admin_id,
                    resolved_at, created_at, updated_at`,
        [active.id, notes],
      );
      const current = await tx.query(
        `SELECT id, client_id, artist_id, tier_id, brief_summary,
                agreed_price_cents, deposit_amount_cents, final_amount_cents,
                estimated_turnaround_days, update_interval_days, max_revisions_allowed,
                status, deposit_paid, deposit_paid_at, final_paid, final_paid_at,
                sketch_approved, sketch_approved_at, revisions_used,
                next_update_due_at, target_completion_at, created_at, updated_at
           FROM commission_orders
          WHERE id = $1`,
        [id],
      );
      return { dispute: serializeDispute(reviewed.rows[0]), order: serializeOrder(current.rows[0]), refunds: [] };
    }

    if (!CLOSING_RESOLUTIONS.has(resolutionStatus) && !RESUMING_RESOLUTIONS.has(resolutionStatus)) {
      throw validationError([{ field: 'resolutionStatus', issue: 'Unsupported resolution status' }]);
    }
    if (!notes) {
      throw validationError([{ field: 'resolutionNotes', issue: 'Required for a terminal resolution' }]);
    }

    const deliverable = await tx.query(
      'SELECT EXISTS (SELECT 1 FROM order_deliverables WHERE order_id = $1) AS has_deliverable',
      [id],
    );
    const status = nextOrderStatus(resolutionStatus, order, deliverable.rows[0].has_deliverable);

    // Refund outcomes return the paid stages the way they were paid, in this
    // same transaction (all or nothing with the dispute and order updates).
    let refunds = [];
    if (CLOSING_RESOLUTIONS.has(resolutionStatus)) {
      const paid = await tx.query(ORDER_PAYMENTS_SQL, [id, order.client_id]);
      refunds = refundPlan(resolutionStatus, paymentsFromRows(paid.rows));
      if (refunds.length > 0) await applyRefunds(tx, order, refunds, `refund_${active.id}`);
    }

    const resolved = await tx.query(
      `UPDATE disputes
          SET resolution_status    = $2,
              resolution_notes     = $3,
              resolved_by_admin_id = $4,
              resolved_at          = NOW()
        WHERE id = $1
        RETURNING id, order_id, opened_by_user_id, reason_code, details,
                  resolution_status, resolution_notes, resolved_by_admin_id,
                  resolved_at, created_at, updated_at`,
      [active.id, resolutionStatus, notes, admin.id],
    );

    const updated = await tx.query(
      `UPDATE commission_orders
          SET status = $2::varchar,
              next_update_due_at = CASE
                WHEN $2::varchar IN ('SKETCH_REVIEW', 'IN_PROGRESS')
                  THEN LEAST(NOW() + make_interval(days => update_interval_days::int), target_completion_at)
                ELSE NULL
              END
        WHERE id = $1 AND status = 'DISPUTED'
        RETURNING id, client_id, artist_id, tier_id, brief_summary,
                  agreed_price_cents, deposit_amount_cents, final_amount_cents,
                  estimated_turnaround_days, update_interval_days, max_revisions_allowed,
                  status, deposit_paid, deposit_paid_at, final_paid, final_paid_at,
                  sketch_approved, sketch_approved_at, revisions_used,
                  next_update_due_at, target_completion_at, created_at, updated_at`,
      [id, status],
    );

    // Work or payment is open again: the order comes back for anyone who had
    // archived or deleted it while it was disputed (docs/openapi.json deleteOrder).
    if (!['COMPLETED', 'CANCELLED', 'DISPUTED'].includes(updated.rows[0]?.status)) {
      await tx.query('DELETE FROM order_user_states WHERE order_id = $1', [id]);
    }

    return { dispute: serializeDispute(resolved.rows[0]), order: serializeOrder(updated.rows[0]), refunds };
  });
}

// ---------------------------------------------------------------------------
// GET /api/admin/disputes (ADMIN only)
// ---------------------------------------------------------------------------
const ACTIVE_DISPUTES_SQL = `
WITH active AS (
  SELECT d.id, d.order_id, d.opened_by_user_id, d.reason_code, d.details,
         d.resolution_status, d.resolution_notes, d.resolved_by_admin_id,
         d.resolved_at, d.created_at, d.updated_at
    FROM disputes d
   WHERE d.resolution_status IN ('OPEN', 'UNDER_REVIEW')
     AND ($1::varchar IS NULL OR d.resolution_status = $1::varchar)
)
SELECT (SELECT COUNT(*)::int FROM active) AS total_items,
       COALESCE((
         SELECT json_agg(q ORDER BY q.created_at, q.id)
           FROM (
             SELECT a.*,
                    o.client_id, o.artist_id,
                    o.status            AS order_status,
                    o.brief_summary,
                    ct.title            AS piece_title,
                    o.agreed_price_cents, o.deposit_amount_cents, o.final_amount_cents,
                    o.deposit_paid, o.final_paid,
                    o.created_at        AS order_created_at,
                    EXISTS (SELECT 1 FROM order_deliverables dl WHERE dl.order_id = o.id) AS has_deliverable,
                    COALESCE((
                      SELECT json_agg(json_build_object(
                               'stage', t.stage, 'method', t.method,
                               'amount_cents', t.amount_cents, 'created_at', t.created_at)
                             ORDER BY CASE t.stage WHEN 'DEPOSIT' THEN 0 ELSE 1 END)
                        FROM wallet_transactions t
                       WHERE t.order_id = o.id AND t.user_id = o.client_id AND t.kind = 'PAYMENT'
                    ), '[]'::json) AS payments
               FROM active a
               JOIN commission_orders o ON o.id = a.order_id
               JOIN commission_tiers ct ON ct.id = o.tier_id
              ORDER BY a.created_at, a.id
              LIMIT $2::int OFFSET $3::int
           ) q
       ), '[]'::json) AS items`;

/**
 * The Crab Court's review queue. The route requires role ADMIN; the role is
 * re-read from the database here too, so a demoted session can't list disputes.
 * Read-only: no row locks.
 *
 * @param {{ id: string }} admin  req.user
 * @param {{ status?: string, page?: number, limit?: number }} options
 */
export async function listActiveDisputes(admin, { status, page = 1, limit = 20 } = {}) {
  const actor = await query('SELECT role, is_active FROM users WHERE id = $1', [admin.id]);
  if (actor.rows[0]?.role !== 'ADMIN' || !actor.rows[0]?.is_active) {
    throw forbidden('Only an administrator may review disputes.');
  }
  const { rows } = await query(ACTIVE_DISPUTES_SQL, [status ?? null, limit, (page - 1) * limit]);
  const raw = rows[0]?.items ?? [];
  const items = await addParties(raw.map((r) => ({ clientId: r.client_id, artistId: r.artist_id, raw: r })));
  return {
    items: items.map(({ raw: r, parties }) => {
      const payments = paymentsFromRows(r.payments);
      return {
        dispute: serializeDispute(r),
        order: {
          id: r.order_id,
          status: r.order_status,
          briefSummary: r.brief_summary,
          pieceTitle: r.piece_title,
          agreedPriceCents: Number(r.agreed_price_cents),
          depositAmountCents: Number(r.deposit_amount_cents),
          finalAmountCents: Number(r.final_amount_cents),
          depositPaid: Boolean(r.deposit_paid),
          finalPaid: Boolean(r.final_paid),
          hasDeliverable: Boolean(r.has_deliverable),
          createdAt: toIso(r.order_created_at),
        },
        parties,
        payments,
        refundPreview: {
          full: refundPlan('RESOLVED_REFUND', payments),
          partial: refundPlan('RESOLVED_PARTIAL_REFUND', payments),
        },
      };
    }),
    pagination: buildPagination(page, limit, rows[0]?.total_items ?? 0),
  };
}
