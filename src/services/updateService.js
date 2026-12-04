/**
 * CrabInk Order Updates Service — unlimited SKETCH / WIP_PROGRESS / BONUS_WIP
 * artist updates and quota-limited client REVISION_NOTEs.
 *
 * Static, parameterized SQL only. Every artist progress update rolls the WIP
 * window forward, capped at the order's completion target:
 *   next_update_due_at = LEAST(NOW() + update_interval_days, target_completion_at)
 *
 * Sketch-first: while an order is PENDING_DEPOSIT the artist may post SKETCH
 * updates only (the watermarked initial sketch the client sees before paying).
 * Revision notes keep up to 5 reference pictures in order_update_images.
 */

import { query, withTransaction } from '../config/postgres.js';
import { authorizeOrderRead, loadOrderForParticipant } from '../middleware/bola.js';
import { conflict, forbidden } from '../middleware/errorHandler.js';
import { buildPagination, serializeOrderUpdate } from './serializers.js';

const ARTIST_UPDATE_TYPES = new Set(['SKETCH', 'WIP_PROGRESS', 'BONUS_WIP']);
const ACTIVE_UPDATE_STATUSES = new Set(['SKETCH_REVIEW', 'IN_PROGRESS']);
// The initial sketch comes before the deposit.
const PRE_DEPOSIT_UPDATE_TYPES = new Set(['SKETCH']);

const LIST_UPDATES_SQL = `
WITH matches AS (
  SELECT id, order_id, author_id, update_type, notes, preview_asset_url, created_at,
         COALESCE((SELECT json_agg(i.image_src ORDER BY i.position)
                     FROM order_update_images i
                    WHERE i.update_id = order_updates.id), '[]'::json) AS reference_images
    FROM order_updates
   WHERE order_id = $1::uuid
     AND ($2::varchar IS NULL OR update_type = $2::varchar)
)
SELECT (SELECT COUNT(*)::int FROM matches) AS total_items,
       COALESCE((
         SELECT json_agg(p ORDER BY p.created_at ASC, p.id)
           FROM (SELECT * FROM matches
                  ORDER BY created_at ASC, id
                  LIMIT $3::int OFFSET $4::int) p
       ), '[]'::json) AS items`;

/**
 * GET /api/orders/{id}/updates
 * Defense in depth: re-authorizes the viewer (order client / artist, or ADMIN)
 * against the order row before reading, independent of the route guard.
 *
 * @param {string} orderId
 * @param {{ id: string, role: string }} viewer  req.user
 */
export async function listOrderUpdates(orderId, viewer, { updateType, page = 1, limit = 20 } = {}) {
  await authorizeOrderRead({ query }, orderId, viewer);
  const { rows } = await query(LIST_UPDATES_SQL, [
    orderId,
    updateType ?? null,
    limit,
    (page - 1) * limit,
  ]);
  return {
    orderId,
    items: (rows[0]?.items ?? []).map(serializeOrderUpdate),
    pagination: buildPagination(page, limit, rows[0]?.total_items ?? 0),
  };
}

/**
 * POST /api/orders/{id}/updates — `author_id` is always the caller.
 */
export async function createOrderUpdate(
  orderId,
  userId,
  { updateType, notes, previewAssetUrl = null, referenceImages = [] },
) {
  return withTransaction(async (tx) => {
    const { order, participantRole } = await loadOrderForParticipant(tx, orderId, userId, {
      forUpdate: true,
      as: ['client', 'artist'],
    });

    if (ARTIST_UPDATE_TYPES.has(updateType) && participantRole !== 'artist') {
      throw forbidden(`Only the order artist may post ${updateType} updates.`);
    }
    if (updateType === 'REVISION_NOTE' && participantRole !== 'client') {
      throw forbidden('Only the order client may post REVISION_NOTE updates.');
    }
    const preDeposit = order.status === 'PENDING_DEPOSIT';
    if (preDeposit && !PRE_DEPOSIT_UPDATE_TYPES.has(updateType)) {
      throw conflict('Only the initial sketch can be posted before the deposit is paid.');
    }
    if (!preDeposit && !ACTIVE_UPDATE_STATUSES.has(order.status)) {
      throw conflict(`Order updates cannot be posted while order is in status ${order.status}.`);
    }

    if (updateType === 'REVISION_NOTE') {
      // Atomic quota check + increment (row is also locked above).
      const consumed = await tx.query(
        `UPDATE commission_orders
            SET revisions_used = revisions_used + 1
          WHERE id = $1 AND client_id = $2
            AND revisions_used < max_revisions_allowed
          RETURNING revisions_used`,
        [orderId, userId],
      );
      if (consumed.rows.length === 0) {
        throw conflict('Maximum revision limit for this commission order has been reached.');
      }
    } else if (!preDeposit) {
      // The WIP clock starts with the deposit; a pre-deposit sketch does not move it.
      await tx.query(
        `UPDATE commission_orders
            SET next_update_due_at = LEAST(NOW() + make_interval(days => update_interval_days::int),
                                           target_completion_at)
          WHERE id = $1 AND artist_id = $2`,
        [orderId, userId],
      );
    }

    const { rows } = await tx.query(
      `INSERT INTO order_updates (order_id, author_id, update_type, notes, preview_asset_url)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, order_id, author_id, update_type, notes, preview_asset_url, created_at`,
      [orderId, userId, updateType, notes.trim(), previewAssetUrl ?? null],
    );
    const update = rows[0];
    update.reference_images = [];
    if (referenceImages.length > 0) {
      const images = await tx.query(
        `INSERT INTO order_update_images (update_id, position, image_src)
         SELECT $1, (t.ord - 1)::smallint, t.src
           FROM unnest($2::text[]) WITH ORDINALITY AS t(src, ord)
         RETURNING position, image_src`,
        [update.id, referenceImages],
      );
      update.reference_images = images.rows
        .sort((a, b) => a.position - b.position)
        .map((r) => r.image_src);
    }
    return serializeOrderUpdate(update);
  });
}
