/**
 * CrabInk Order Disputes Service.
 *
 * Static, parameterized SQL only. Opening a dispute locks the order, requires
 * no active dispute (also enforced by uq_disputes_one_active_per_order), and
 * moves the order to DISPUTED in the same transaction.
 */

import { query, withTransaction } from '../config/postgres.js';
import { authorizeOrderRead, loadOrderForParticipant } from '../middleware/bola.js';
import { conflict } from '../middleware/errorHandler.js';
import { serializeDispute } from './serializers.js';

const NON_DISPUTABLE_STATUSES = new Set(['PENDING_DEPOSIT', 'CANCELLED']);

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
