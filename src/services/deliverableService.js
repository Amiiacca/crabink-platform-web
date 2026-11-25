/**
 * CrabInk Deliverables & Final Payment Service.
 *
 * Final-asset gate (contract + schema):
 *   - Clients read through `v_client_order_deliverables`, which returns
 *     `final_asset_key` / `final_file_sha256` as NULL until
 *     `commission_orders.final_paid = TRUE`. The serializer gates again.
 *   - `requireUnlocked=true` before final payment → 403 Forbidden.
 *   - `final_paid` is read fresh from the database, never from the request.
 *
 * Static, parameterized SQL only; state changes are transactional with row locks.
 */

import { query, withTransaction } from '../config/postgres.js';
import { authorizeOrderRead, loadOrderForParticipant } from '../middleware/bola.js';
import { conflict, forbidden, notFound } from '../middleware/errorHandler.js';
import { serializeDeliverable, serializeOrder } from './serializers.js';

/**
 * GET /api/orders/{id}/deliverable
 *
 * Defense in depth: the viewer's role is re-derived here from the order row
 * (client_id / artist_id, or ADMIN), never taken from the caller. Only the
 * artist reads the raw row; clients and admins read the redacting view, so a
 * locked final asset never leaves the database for them.
 *
 * @param {string} orderId
 * @param {{ id: string, role: string }} viewer  req.user
 * @param {{ requireUnlocked?: boolean }} [options]
 */
export async function getOrderDeliverable(orderId, viewer, { requireUnlocked = false } = {}) {
  const { viewerRole } = await authorizeOrderRead({ query }, orderId, viewer);

  let result;
  if (viewerRole === 'artist') {
    result = await query(
      `SELECT d.id, d.order_id, d.uploaded_by_artist_id, d.watermark_preview_url,
              d.final_asset_key, d.final_file_sha256, d.released_at, d.created_at, d.updated_at,
              o.final_paid
         FROM order_deliverables d
         JOIN commission_orders o ON o.id = d.order_id
        WHERE d.order_id = $1`,
      [orderId],
    );
  } else if (viewerRole === 'client' || viewerRole === 'admin') {
    result = await query(
      `SELECT id, order_id, uploaded_by_artist_id, watermark_preview_url,
              final_asset_key, final_file_sha256, released_at, created_at, updated_at,
              unlocked AS final_paid
         FROM v_client_order_deliverables
        WHERE order_id = $1`,
      [orderId],
    );
  } else {
    throw forbidden(); // fail closed on any unexpected role
  }

  const row = result.rows[0];
  if (!row) throw notFound('Deliverable has not been uploaded for this order yet.');

  if (requireUnlocked && !row.final_paid) {
    throw forbidden('Final payment is required before unlocking the final asset.');
  }

  return serializeDeliverable(row, { finalPaid: row.final_paid, viewerRole });
}

/**
 * POST /api/orders/{id}/deliverable — artist only.
 */
export async function submitOrderDeliverable(
  orderId,
  artistId,
  { watermarkPreviewUrl, finalAssetKey, finalFileSha256 = null },
) {
  return withTransaction(async (tx) => {
    const { order } = await loadOrderForParticipant(tx, orderId, artistId, {
      forUpdate: true,
      as: ['artist'],
    });
    if (order.status !== 'IN_PROGRESS' || !order.sketch_approved) {
      throw conflict('Deliverable can only be submitted while the order is IN_PROGRESS with an approved sketch.');
    }

    // uq_order_deliverables_order_id also backs this (23505 → 409).
    const existing = await tx.query('SELECT id FROM order_deliverables WHERE order_id = $1', [orderId]);
    if (existing.rows.length > 0) {
      throw conflict('A deliverable has already been submitted for this order.');
    }

    const { rows } = await tx.query(
      `INSERT INTO order_deliverables
         (order_id, uploaded_by_artist_id, watermark_preview_url, final_asset_key, final_file_sha256)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, order_id, uploaded_by_artist_id, watermark_preview_url,
                 final_asset_key, final_file_sha256, released_at, created_at, updated_at`,
      [orderId, artistId, watermarkPreviewUrl.trim(), finalAssetKey.trim(), finalFileSha256 ?? null],
    );

    await tx.query(
      `UPDATE commission_orders
          SET status = 'AWAITING_FINAL_PAYMENT',
              next_update_due_at = NULL
        WHERE id = $1 AND artist_id = $2`,
      [orderId, artistId],
    );

    return serializeDeliverable(rows[0], { finalPaid: false, viewerRole: 'artist' });
  });
}

/**
 * POST /api/orders/{id}/pay-final — client only. Completes the order, releases
 * the deliverable, and credits the artist, atomically.
 * `paymentReference` / `idempotencyKey` have no schema column yet (not persisted).
 */
export async function payOrderFinal(orderId, clientId, _payment = {}) {
  return withTransaction(async (tx) => {
    const { order } = await loadOrderForParticipant(tx, orderId, clientId, {
      forUpdate: true,
      as: ['client'],
    });
    if (order.status !== 'AWAITING_FINAL_PAYMENT' || !order.deposit_paid || order.final_paid) {
      throw conflict('Final payment is only allowed while the order is AWAITING_FINAL_PAYMENT.');
    }

    const deliverable = await tx.query(
      'SELECT id FROM order_deliverables WHERE order_id = $1 FOR UPDATE',
      [orderId],
    );
    if (deliverable.rows.length === 0) {
      throw conflict('Cannot process final payment before a deliverable is registered.');
    }

    const orderResult = await tx.query(
      `UPDATE commission_orders
          SET final_paid = TRUE,
              final_paid_at = NOW(),
              status = 'COMPLETED',
              next_update_due_at = NULL
        WHERE id = $1 AND client_id = $2
        RETURNING id, client_id, artist_id, tier_id, brief_summary,
                  agreed_price_cents, deposit_amount_cents, final_amount_cents,
                  estimated_turnaround_days, update_interval_days, max_revisions_allowed,
                  status, deposit_paid, deposit_paid_at, final_paid, final_paid_at,
                  sketch_approved, sketch_approved_at, revisions_used,
                  next_update_due_at, target_completion_at, created_at, updated_at`,
      [orderId, clientId],
    );

    const deliverableResult = await tx.query(
      `UPDATE order_deliverables
          SET released_at = NOW()
        WHERE order_id = $1
        RETURNING id, order_id, uploaded_by_artist_id, watermark_preview_url,
                  final_asset_key, final_file_sha256, released_at, created_at, updated_at`,
      [orderId],
    );

    await tx.query(
      `UPDATE artist_profiles
          SET completed_orders_count = completed_orders_count + 1
        WHERE user_id = $1`,
      [order.artist_id],
    );

    return {
      order: serializeOrder(orderResult.rows[0]),
      deliverable: serializeDeliverable(deliverableResult.rows[0], { finalPaid: true, viewerRole: 'client' }),
    };
  });
}
