/**
 * CrabInk Commission Tier Service — listing, search, and owner updates.
 *
 * Static, parameterized SQL only: optional filters and partial updates use the
 * `($n IS NULL OR ...)` / `COALESCE($n, column)` patterns, so no SQL text is
 * assembled at runtime. Tier edits affect future orders only — existing orders
 * keep their snapshotted terms.
 */

import { query, withTransaction } from '../config/postgres.js';
import { notFound, validationError } from '../middleware/errorHandler.js';
import { buildPagination, serializeTier } from './serializers.js';

// Single implementation lives with artist profile creation.
export { createTier } from './artistService.js';

const LIST_TIERS_SQL = `
WITH matches AS (
  SELECT ct.id, ct.artist_id, ct.title, ct.description, ct.medium_summary,
         ct.base_price_cents, ct.estimated_turnaround_days, ct.update_interval_days,
         ct.max_revisions, ct.is_active, ct.created_at, ct.updated_at,
         CASE WHEN $1::text IS NULL THEN 0
              ELSE ts_rank(ct.search_vector, plainto_tsquery('english', $1::text)) END AS relevance
    FROM commission_tiers ct
    JOIN users u ON u.id = ct.artist_id
   WHERE ct.is_active = TRUE
     AND u.is_active = TRUE
     AND ($1::text IS NULL OR ct.search_vector @@ plainto_tsquery('english', $1::text))
     AND ($2::uuid IS NULL OR ct.artist_id = $2::uuid)
     AND ($3::int  IS NULL OR ct.base_price_cents >= $3::int)
     AND ($4::int  IS NULL OR ct.base_price_cents <= $4::int)
)
SELECT (SELECT COUNT(*)::int FROM matches) AS total_items,
       COALESCE((
         SELECT json_agg(p ORDER BY p.rn)
           FROM (SELECT *, ROW_NUMBER() OVER (
                             ORDER BY relevance DESC, base_price_cents ASC, created_at DESC, id) AS rn
                   FROM matches
                  ORDER BY rn
                  LIMIT $5::int OFFSET $6::int) p
       ), '[]'::json) AS items`;

/** GET /api/tiers */
export async function listTiers({ q, artistId, minPriceCents, maxPriceCents, page = 1, limit = 20 }) {
  const text = typeof q === 'string' && q.trim() ? q.trim() : null;
  const { rows } = await query(LIST_TIERS_SQL, [
    text,
    artistId ?? null,
    minPriceCents ?? null,
    maxPriceCents ?? null,
    limit,
    (page - 1) * limit,
  ]);
  return {
    items: (rows[0]?.items ?? []).map(serializeTier),
    pagination: buildPagination(page, limit, rows[0]?.total_items ?? 0),
  };
}

/**
 * GET /api/artists/{id}/tiers
 * The controller enforces that `includeInactive` is only honored for the
 * authenticated owning artist (401/403) before calling this.
 */
export async function listArtistTiers(artistId, { includeInactive = false } = {}) {
  const id = artistId.toLowerCase();

  const artist = await query(
    `SELECT ap.user_id
       FROM artist_profiles ap
       JOIN users u ON u.id = ap.user_id
      WHERE ap.user_id = $1 AND u.is_active = TRUE`,
    [id],
  );
  if (artist.rows.length === 0) throw notFound('Artist profile not found.');

  const { rows } = await query(
    `SELECT id, artist_id, title, description, medium_summary, base_price_cents,
            estimated_turnaround_days, update_interval_days, max_revisions,
            is_active, created_at, updated_at
       FROM commission_tiers
      WHERE artist_id = $1
        AND ($2::boolean OR is_active = TRUE)
      ORDER BY is_active DESC, base_price_cents ASC, created_at ASC`,
    [id, includeInactive === true],
  );

  return { artistId: id, items: rows.map(serializeTier) };
}

const UPDATE_TIER_SQL = `
UPDATE commission_tiers
   SET title                     = COALESCE($3::varchar,  title),
       description               = COALESCE($4::text,     description),
       medium_summary            = COALESCE($5::varchar,  medium_summary),
       base_price_cents          = COALESCE($6::int,      base_price_cents),
       estimated_turnaround_days = COALESCE($7::smallint, estimated_turnaround_days),
       update_interval_days      = COALESCE($8::smallint, update_interval_days),
       max_revisions             = COALESCE($9::smallint, max_revisions),
       is_active                 = COALESCE($10::boolean, is_active)
 WHERE id = $1 AND artist_id = $2
RETURNING id, artist_id, title, description, medium_summary, base_price_cents,
          estimated_turnaround_days, update_interval_days, max_revisions,
          is_active, created_at, updated_at`;

/**
 * PATCH /api/tiers/{id} — ownership enforced by requireTierOwner and again by
 * `WHERE artist_id = $2` under a row lock.
 */
export async function updateTier(tierId, artistId, payload) {
  const id = tierId.toLowerCase();
  const ownerId = artistId.toLowerCase();

  return withTransaction(async (tx) => {
    const existingResult = await tx.query(
      `SELECT estimated_turnaround_days, update_interval_days
         FROM commission_tiers
        WHERE id = $1 AND artist_id = $2
          FOR UPDATE`,
      [id, ownerId],
    );
    const existing = existingResult.rows[0];
    if (!existing) throw notFound('Commission tier not found.');

    const turnaround = payload.estimatedTurnaroundDays ?? existing.estimated_turnaround_days;
    const interval = payload.updateIntervalDays ?? existing.update_interval_days;
    if (interval > turnaround) {
      throw validationError([
        { field: 'updateIntervalDays', issue: 'Must be less than or equal to estimatedTurnaroundDays' },
      ]);
    }

    const { rows } = await tx.query(UPDATE_TIER_SQL, [
      id,
      ownerId,
      payload.title?.trim() ?? null,
      payload.description?.trim() ?? null,
      payload.mediumSummary?.trim() ?? null,
      payload.basePriceCents ?? null,
      payload.estimatedTurnaroundDays ?? null,
      payload.updateIntervalDays ?? null,
      payload.maxRevisions ?? null,
      payload.isActive ?? null,
    ]);
    return serializeTier(rows[0]);
  });
}
