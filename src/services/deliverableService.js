/**
 * CrabInk Deliverables & Final Payment Service.
 *
 * Final-asset gate (contract + schema):
 *   - Clients read through `v_client_order_deliverables`, which returns
 *     `final_asset_key` / `final_file_sha256` / `final_asset_url` as NULL until
 *     the order is COMPLETED with `final_paid = TRUE` (migration 007). The
 *     serializer gates again on the same two conditions.
 *   - `requireUnlocked=true` before final payment → 403 Forbidden.
 *   - `final_paid` is read fresh from the database, never from the request.
 *
 * Uploaded final files (order_deliverable_files) are never selected by these
 * reads: only their metadata is, gated the same way. The bytes leave the
 * database only through getDeliverableFile, for the order's client or artist,
 * once the order is COMPLETED with final_paid = TRUE.
 *
 * Static, parameterized SQL only; state changes are transactional with row locks.
 */

import { createHash } from 'node:crypto';
import { query, withTransaction } from '../config/postgres.js';
import { authorizeOrderRead, loadOrderForParticipant } from '../middleware/bola.js';
import { conflict, forbidden, notFound } from '../middleware/errorHandler.js';
import { serializeDeliverable, serializeOrder } from './serializers.js';
import { assertUsablePaymentMethod } from './paymentMethodService.js';
import { recordOrderPayment } from './walletService.js';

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
  const { order, viewerRole } = await authorizeOrderRead({ query }, orderId, viewer);

  let result;
  if (viewerRole === 'artist') {
    result = await query(
      `SELECT d.id, d.order_id, d.uploaded_by_artist_id, d.watermark_preview_url,
              d.final_asset_key, d.final_file_sha256, d.released_at, d.created_at, d.updated_at,
              d.final_asset_url,
              (SELECT json_build_object('mimeType', f.mime_type, 'byteSize', f.byte_size,
                                        'width', f.width, 'height', f.height)
                 FROM order_deliverable_files f WHERE f.deliverable_id = d.id) AS final_file,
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
              final_asset_url, final_file,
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

  // Unlocked = paid in full AND COMPLETED (the client view applies the same gate in SQL).
  const unlocked = row.final_paid === true && order.status === 'COMPLETED';
  if (requireUnlocked && !unlocked) {
    throw forbidden('Final payment is required before unlocking the final asset.');
  }

  return serializeDeliverable(row, { finalPaid: row.final_paid, orderStatus: order.status, viewerRole });
}

/**
 * POST /api/orders/{id}/deliverable — artist only.
 */
export async function submitOrderDeliverable(
  orderId,
  artistId,
  { watermarkPreviewUrl, finalImage = null, finalAssetUrl = null, finalAssetKey = null, finalFileSha256 = null },
) {
  // Uploaded artwork: the server names it and fingerprints the exact bytes.
  const key = finalImage ? `uploads/orders/${orderId}/final.${finalImage.ext}` : finalAssetKey;
  const sha256 = finalImage ? createHash('sha256').update(finalImage.bytes).digest('hex') : finalFileSha256;
  // A link-only deliverable still gets a descriptive (non-secret) key.
  const storageKey = key ?? `links/orders/${orderId}/final`;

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
         (order_id, uploaded_by_artist_id, watermark_preview_url, final_asset_key, final_file_sha256, final_asset_url)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, order_id, uploaded_by_artist_id, watermark_preview_url,
                 final_asset_key, final_file_sha256, released_at, created_at, updated_at,
                 final_asset_url`,
      [orderId, artistId, watermarkPreviewUrl, storageKey, sha256 ?? null, finalAssetUrl],
    );
    const deliverable = rows[0];
    deliverable.final_file = null;
    if (finalImage) {
      await tx.query(
        `INSERT INTO order_deliverable_files (deliverable_id, mime_type, byte_size, width, height, content)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [deliverable.id, finalImage.mimeType, finalImage.bytes.length, finalImage.width, finalImage.height, finalImage.bytes],
      );
      deliverable.final_file = {
        mimeType: finalImage.mimeType,
        byteSize: finalImage.bytes.length,
        width: finalImage.width,
        height: finalImage.height,
      };
    }

    await tx.query(
      `UPDATE commission_orders
          SET status = 'AWAITING_FINAL_PAYMENT',
              next_update_due_at = NULL
        WHERE id = $1 AND artist_id = $2`,
      [orderId, artistId],
    );

    return serializeDeliverable(deliverable, { finalPaid: false, orderStatus: 'AWAITING_FINAL_PAYMENT', viewerRole: 'artist' });
  });
}

/**
 * POST /api/orders/{id}/pay-final — client only. Completes the order, releases
 * the deliverable, and credits the artist, atomically. With ACCOUNT_FUNDS the
 * client's balance is debited in the same transaction (409 INSUFFICIENT_FUNDS
 * rolls everything back); the artist's balance is credited either way.
 */
export async function payOrderFinal(orderId, clientId, payment = {}) {
  return withTransaction(async (tx) => {
    const { order } = await loadOrderForParticipant(tx, orderId, clientId, {
      forUpdate: true,
      as: ['client'],
    });
    if (order.status !== 'AWAITING_FINAL_PAYMENT' || !order.deposit_paid || order.final_paid) {
      throw conflict('Final payment is only allowed while the order is AWAITING_FINAL_PAYMENT.');
    }

    // Paying with a saved card: it must be the payer's own and still valid.
    const source = payment.source === 'ACCOUNT_FUNDS' ? 'ACCOUNT_FUNDS' : 'CARD';
    if (source === 'CARD' && payment.savedPaymentMethodId) {
      await assertUsablePaymentMethod(tx, payment.savedPaymentMethodId, clientId);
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
                  final_asset_key, final_file_sha256, released_at, created_at, updated_at,
                  final_asset_url,
                  (SELECT json_build_object('mimeType', f.mime_type, 'byteSize', f.byte_size,
                                            'width', f.width, 'height', f.height)
                     FROM order_deliverable_files f
                    WHERE f.deliverable_id = order_deliverables.id) AS final_file`,
      [orderId],
    );

    await tx.query(
      `UPDATE artist_profiles
          SET completed_orders_count = completed_orders_count + 1
        WHERE user_id = $1`,
      [order.artist_id],
    );

    await recordOrderPayment(tx, {
      orderId,
      clientId,
      artistId: order.artist_id,
      stage: 'FINAL',
      amountCents: Number(orderResult.rows[0].final_amount_cents),
      source,
      paymentReference: payment.paymentReference ?? null,
    });

    return {
      order: serializeOrder(orderResult.rows[0]),
      deliverable: serializeDeliverable(deliverableResult.rows[0], { finalPaid: true, orderStatus: 'COMPLETED', viewerRole: 'client' }),
    };
  });
}

/**
 * GET /api/orders/{id}/deliverable/file — the uploaded original.
 *   - The order's artist (who uploaded it) may view it at any time.
 *   - The order's client only once the order is COMPLETED with final_paid = TRUE;
 *     before that they only ever get the watermarked preview.
 *   - Nobody else (admins included).
 * The gate is checked before anything about the file is read, and repeated in
 * the SQL that reads the bytes.
 *
 * @param {string} orderId
 * @param {string} userId  req.user.id
 */
export async function getDeliverableFile(orderId, userId) {
  const orderResult = await query(
    `SELECT status, final_paid, artist_id = $2 AS is_artist
       FROM commission_orders
      WHERE id = $1 AND (client_id = $2 OR artist_id = $2)`,
    [orderId, userId],
  );
  const order = orderResult.rows[0];
  if (!order) throw forbidden(); // not a participant (the route guard already said so)
  if (!order.is_artist && (order.status !== 'COMPLETED' || !order.final_paid)) {
    throw forbidden('The final file unlocks once the final balance is paid.');
  }

  const { rows } = await query(
    `SELECT f.mime_type, f.content
       FROM order_deliverable_files f
       JOIN order_deliverables d ON d.id = f.deliverable_id
       JOIN commission_orders o ON o.id = d.order_id
      WHERE d.order_id = $1
        AND (
              o.artist_id = $2
           OR (o.client_id = $2 AND o.final_paid = TRUE AND o.status = 'COMPLETED')
            )`,
    [orderId, userId],
  );
  const file = rows[0];
  if (!file) throw notFound('This order\'s final piece was shared as a link or storage key, not an uploaded file.');
  const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }[file.mime_type] ?? 'bin';
  return { mimeType: file.mime_type, bytes: file.content, ext };
}
