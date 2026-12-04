/**
 * CrabInk Artist Service — artist profiles (PostgreSQL, authoritative) +
 * ArtistShowcase portfolio documents (MongoDB, non-authoritative), commission
 * tier creation, and combined discovery search.
 *
 * Constitution Rule 3:
 *   - Every SQL statement is a static string; optional filters use the
 *     `($n::type IS NULL OR ...)` pattern, so no SQL text is ever assembled.
 *   - Mongo filters only contain operators we build ourselves, wrapped in
 *     `mongoose.trusted()` so the global `sanitizeFilter` leaves them intact
 *     while still neutralizing any operator that arrives from user input.
 *   - MongoDB never stores order/payment state.
 */

import mongoose from 'mongoose';
import { query, withTransaction } from '../config/postgres.js';
import ArtistShowcase from '../models/mongoose/ArtistShowcase.js';
import { HttpError, conflict, forbidden, notFound, validationError } from '../middleware/errorHandler.js';
import {
  buildPagination,
  serializeArtistDetail,
  serializeArtistSummary,
  serializeTier,
} from './serializers.js';

// Who may start artist onboarding (ADMIN accounts never sell).
const ONBOARDING_ROLES = new Set(['CLIENT', 'ARTIST', 'BOTH']);
/** Role an artist account gets: seller-only, or selling and buying. */
const sellingRole = (sellerOnly) => (sellerOnly ? 'ARTIST' : 'BOTH');

// Open purchases the caller made as a client, by what still has to happen.
const OPEN_PURCHASES_SQL = `
SELECT COUNT(*) FILTER (WHERE o.status = 'PENDING_DEPOSIT')::int AS unpaid_deposit,
       COUNT(*) FILTER (WHERE o.deposit_paid
                          AND o.status IN ('SKETCH_REVIEW', 'IN_PROGRESS', 'AWAITING_FINAL_PAYMENT'))::int AS unpaid_final,
       COUNT(*) FILTER (WHERE o.status = 'DISPUTED'
                          OR EXISTS (SELECT 1 FROM disputes d
                                      WHERE d.order_id = o.id
                                        AND d.resolution_status IN ('OPEN', 'UNDER_REVIEW')))::int AS active_dispute
  FROM commission_orders o
 WHERE o.client_id = $1`;

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/**
 * A seller-only (ARTIST) account cannot buy, so it must not be left holding
 * purchases it still owes something on. Call with the user row locked FOR
 * UPDATE: createOrder takes it FOR SHARE, so no new order can slip in.
 * Throws 409 with one detail per blocking reason.
 */
async function assertNoOpenPurchases(tx, userId) {
  const { rows } = await tx.query(OPEN_PURCHASES_SQL, [userId]);
  const open = rows[0] ?? {};
  const details = [];
  if (open.unpaid_deposit > 0) {
    details.push({
      field: 'sellerOnly',
      issue: `UNPAID_DEPOSIT: you have ${plural(open.unpaid_deposit, 'order', 'orders')} waiting for a deposit. Cancel unpaid deposit orders first.`,
    });
  }
  if (open.unpaid_final > 0) {
    details.push({
      field: 'sellerOnly',
      issue: `AWAITING_FULL_PAYMENT: ${plural(open.unpaid_final, 'order is', 'orders are')} still in progress after the deposit. Wait until they are finished and paid in full.`,
    });
  }
  if (open.active_dispute > 0) {
    details.push({
      field: 'sellerOnly',
      issue: `ACTIVE_DISPUTE: ${plural(open.active_dispute, 'order has', 'orders have')} a dispute with the Crab Court. Wait until it is resolved.`,
    });
  }
  if (details.length > 0) {
    throw new HttpError(
      409,
      'CONFLICT',
      'You can switch to seller-only once your own purchases are wrapped up.',
      details,
    );
  }
}
const MAX_TEXT_MATCHES = 1000;

// ---------------------------------------------------------------------------
// MongoDB showcase lookups
// ---------------------------------------------------------------------------

/** Showcase owners matching a medium and/or tag on the showcase or any portfolio sample. */
async function showcaseIdsByMediumTag(medium, tag) {
  // Only primitive strings ever reach the filter — never objects/operators.
  if ((medium !== undefined && typeof medium !== 'string') || (tag !== undefined && typeof tag !== 'string')) {
    throw validationError([{ field: 'medium/tag', issue: 'Must be a string' }]);
  }
  const clauses = [];
  if (medium) {
    const m = medium.trim().toLowerCase();
    clauses.push({ $or: [{ mediums: m }, { 'portfolioSamples.medium': m }] });
  }
  if (tag) {
    const t = tag.trim().toLowerCase();
    clauses.push({ $or: [{ tags: t }, { 'portfolioSamples.tags': t }] });
  }

  const docs = await ArtistShowcase.find({ $and: clauses }, { postgresUserId: 1, _id: 0 }).lean();
  return docs.map((d) => d.postgresUserId);
}

/** Showcase owners whose showcase text index (mediums, tags, style notes, sample titles/tags) matches q. */
async function showcaseIdsByText(q) {
  const docs = await ArtistShowcase.find(
    { $text: mongoose.trusted({ $search: q }) },
    { postgresUserId: 1, _id: 0 },
  )
    .limit(MAX_TEXT_MATCHES)
    .lean();
  return docs.map((d) => d.postgresUserId);
}

async function showcaseSummariesFor(userIds) {
  if (userIds.length === 0) return new Map();
  const docs = await ArtistShowcase.find(
    { postgresUserId: mongoose.trusted({ $in: userIds }) },
    { postgresUserId: 1, mediums: 1, tags: 1, _id: 0 },
  ).lean();
  return new Map(docs.map((d) => [d.postgresUserId, d]));
}

// ---------------------------------------------------------------------------
// GET /api/artists — combined full-text + showcase search
// ---------------------------------------------------------------------------

const LIST_ARTISTS_SQL = `
WITH matches AS (
  SELECT ap.user_id,
         u.username,
         u.display_name,
         ap.bio,
         ap.accepting_commissions,
         ap.commission_cap,
         oc.open_commissions_count,
         (ap.accepting_commissions
          AND (ap.commission_cap IS NULL OR oc.open_commissions_count < ap.commission_cap)) AS open_for_commissions,
         ap.default_update_days,
         ap.grace_period_days,
         ap.completed_orders_count,
         ap.portfolio_doc_id,
         ap.created_at,
         (SELECT MIN(ct.base_price_cents)
            FROM commission_tiers ct
           WHERE ct.artist_id = ap.user_id AND ct.is_active = TRUE) AS starting_price_cents,
         CASE WHEN $1::text IS NULL THEN 0
              ELSE ts_rank(u.search_vector,  plainto_tsquery('english', $1::text)) * 2
                 + ts_rank(ap.search_vector, plainto_tsquery('english', $1::text))
                 + CASE WHEN ap.user_id = ANY (COALESCE($2::uuid[], '{}'::uuid[])) THEN 0.1 ELSE 0 END
         END AS relevance
    FROM artist_profiles ap
    JOIN users u ON u.id = ap.user_id
   -- Open = every status except COMPLETED / CANCELLED (idx_commission_orders_artist_open).
   CROSS JOIN LATERAL (
     SELECT COUNT(*)::int AS open_commissions_count
       FROM commission_orders o
      WHERE o.artist_id = ap.user_id
        AND o.status NOT IN ('COMPLETED', 'CANCELLED')
   ) oc
   WHERE u.is_active = TRUE
     -- acceptingCommissions filters on effective availability (openForCommissions).
     AND ($4::boolean IS NULL
          OR (ap.accepting_commissions
              AND (ap.commission_cap IS NULL OR oc.open_commissions_count < ap.commission_cap)) = $4::boolean)
     AND ($3::uuid[] IS NULL OR ap.user_id = ANY ($3::uuid[]))
     AND (
           $1::text IS NULL
        OR u.search_vector  @@ plainto_tsquery('english', $1::text)
        OR ap.search_vector @@ plainto_tsquery('english', $1::text)
        OR ap.user_id = ANY (COALESCE($2::uuid[], '{}'::uuid[]))
        OR EXISTS (SELECT 1 FROM commission_tiers ct
                    WHERE ct.artist_id = ap.user_id
                      AND ct.is_active = TRUE
                      AND ct.search_vector @@ plainto_tsquery('english', $1::text))
         )
     AND (
           ($5::int IS NULL AND $6::int IS NULL)
        OR EXISTS (SELECT 1 FROM commission_tiers ct
                    WHERE ct.artist_id = ap.user_id
                      AND ct.is_active = TRUE
                      AND ($5::int IS NULL OR ct.base_price_cents >= $5::int)
                      AND ($6::int IS NULL OR ct.base_price_cents <= $6::int))
         )
)
SELECT (SELECT COUNT(*)::int FROM matches) AS total_items,
       COALESCE((
         SELECT json_agg(p ORDER BY p.rn)
           FROM (SELECT *, ROW_NUMBER() OVER (
                             ORDER BY relevance DESC, open_for_commissions DESC,
                                      completed_orders_count DESC, created_at DESC, user_id) AS rn
                   FROM matches
                  ORDER BY rn
                  LIMIT $7::int OFFSET $8::int) p
       ), '[]'::json) AS items`;

export async function listArtists({
  q,
  medium,
  tag,
  acceptingCommissions,
  minPriceCents,
  maxPriceCents,
  page = 1,
  limit = 20,
}) {
  const text = typeof q === 'string' && q.trim() ? q.trim() : null;

  // Medium/tag are hard filters resolved in MongoDB first.
  let filterIds = null;
  if (medium || tag) {
    filterIds = await showcaseIdsByMediumTag(medium, tag);
    if (filterIds.length === 0) {
      return { items: [], pagination: buildPagination(page, limit, 0) };
    }
  }

  // Free text also matches showcase content (OR-ed with PostgreSQL FTS).
  const textIds = text ? await showcaseIdsByText(text) : null;

  const { rows } = await query(LIST_ARTISTS_SQL, [
    text,
    textIds,
    filterIds,
    acceptingCommissions ?? null,
    minPriceCents ?? null,
    maxPriceCents ?? null,
    limit,
    (page - 1) * limit,
  ]);

  const totalItems = rows[0]?.total_items ?? 0;
  const items = rows[0]?.items ?? [];
  const showcases = await showcaseSummariesFor(items.map((r) => r.user_id));

  return {
    items: items.map((r) => serializeArtistSummary(r, showcases.get(r.user_id))),
    pagination: buildPagination(page, limit, totalItems),
  };
}

// ---------------------------------------------------------------------------
// GET /api/artists/{id}
// ---------------------------------------------------------------------------

export async function getArtistById(artistId) {
  const id = artistId.toLowerCase();
  const { rows } = await query(
    `SELECT ap.user_id, u.username, u.display_name, ap.bio, ap.accepting_commissions,
            ap.commission_cap,
            (SELECT COUNT(*)::int FROM commission_orders o
              WHERE o.artist_id = ap.user_id
                AND o.status NOT IN ('COMPLETED', 'CANCELLED')) AS open_commissions_count,
            ap.default_update_days, ap.grace_period_days, ap.completed_orders_count,
            ap.portfolio_doc_id, ap.created_at, ap.updated_at
       FROM artist_profiles ap
       JOIN users u ON u.id = ap.user_id
      WHERE ap.user_id = $1 AND u.is_active = TRUE`,
    [id],
  );
  const artist = rows[0];
  if (!artist) throw notFound('Artist profile not found.');

  const [tiers, showcase] = await Promise.all([
    query(
      `SELECT id, artist_id, title, description, medium_summary, base_price_cents,
              estimated_turnaround_days, update_interval_days, max_revisions,
              is_active, created_at, updated_at
         FROM commission_tiers
        WHERE artist_id = $1 AND is_active = TRUE
        ORDER BY base_price_cents ASC, created_at ASC`,
      [id],
    ),
    ArtistShowcase.findOne({ postgresUserId: id }).lean(),
  ]);

  return serializeArtistDetail(artist, showcase, tiers.rows);
}

// ---------------------------------------------------------------------------
// POST /api/artists — profile + linked showcase
// ---------------------------------------------------------------------------

/**
 * The PostgreSQL row and the Mongo showcase are created inside one PG
 * transaction: if anything fails (including COMMIT), the PG work rolls back
 * and the just-created showcase document is deleted, so neither store is left
 * with an orphan.
 */
export async function createArtistProfile(userId, payload) {
  const id = userId.toLowerCase();
  if (payload.showcase !== undefined) ArtistShowcase.assertSafeInput(payload.showcase);

  let createdDocId = null;
  try {
    await withTransaction(async (tx) => {
      // FOR UPDATE: the role is changed below, in this same transaction.
      const userResult = await tx.query(
        'SELECT role, is_active FROM users WHERE id = $1 FOR UPDATE',
        [id],
      );
      const user = userResult.rows[0];
      if (!user || !user.is_active || !ONBOARDING_ROLES.has(user.role)) {
        throw forbidden('A CLIENT, ARTIST or BOTH account is required to create an artist profile.');
      }
      if (payload.sellerOnly === true) await assertNoOpenPurchases(tx, id);

      const inserted = await tx.query(
        `INSERT INTO artist_profiles (user_id, bio, accepting_commissions, default_update_days, grace_period_days)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (user_id) DO NOTHING
         RETURNING user_id`,
        [
          id,
          payload.bio ?? '',
          payload.acceptingCommissions ?? true,
          payload.defaultUpdateDays ?? 7,
          payload.gracePeriodDays ?? 3,
        ],
      );
      if (inserted.rows.length === 0) {
        throw conflict('Artist profile already exists for this account.');
      }

      // Onboarding unlocks selling: BOTH by default, ARTIST when seller-only.
      await tx.query('UPDATE users SET role = $2 WHERE id = $1', [id, sellingRole(payload.sellerOnly === true)]);

      // No profile existed until this tx, so any showcase for this user is an
      // orphan from an earlier failed attempt — replace it, never merge it.
      await ArtistShowcase.deleteOne({ postgresUserId: id });
      const doc = await ArtistShowcase.create({ ...(payload.showcase ?? {}), postgresUserId: id });
      createdDocId = doc._id;

      await tx.query(
        'UPDATE artist_profiles SET portfolio_doc_id = $2 WHERE user_id = $1',
        [id, String(doc._id)],
      );
    });
  } catch (err) {
    if (createdDocId) {
      await ArtistShowcase.deleteOne({ _id: createdDocId }).catch(() => {});
    }
    throw err;
  }

  return getArtistById(id);
}

// ---------------------------------------------------------------------------
// PATCH /api/artists/{id}
// ---------------------------------------------------------------------------

const UPDATE_PROFILE_SQL = `
UPDATE artist_profiles
   SET bio                   = COALESCE($2::text, bio),
       accepting_commissions = COALESCE($3::boolean, accepting_commissions),
       default_update_days   = COALESCE($4::smallint, default_update_days),
       grace_period_days     = COALESCE($5::smallint, grace_period_days),
       portfolio_doc_id      = COALESCE($6::varchar, portfolio_doc_id),
       commission_cap        = CASE WHEN $7::boolean THEN $8::smallint ELSE commission_cap END
 WHERE user_id = $1`;

/**
 * Caller identity comes from req.user.id (route also runs requireSelf). The
 * profile row is locked for the duration so concurrent PATCHes serialize.
 * Note: the Mongo showcase write cannot be rolled back if the PG update later
 * fails; the showcase is non-authoritative, so that is tolerated.
 */
export async function updateArtistProfile(userId, payload) {
  const id = userId.toLowerCase();
  if (payload.showcase !== undefined) ArtistShowcase.assertSafeInput(payload.showcase);

  await withTransaction(async (tx) => {
    const existing = await tx.query(
      'SELECT user_id FROM artist_profiles WHERE user_id = $1 FOR UPDATE',
      [id],
    );
    if (existing.rows.length === 0) throw notFound('Artist profile not found.');

    // Seller-only switch: checked before any write (including the Mongo
    // showcase), with the user row locked so no new order can slip in.
    if (payload.sellerOnly === true) {
      const user = await tx.query('SELECT role FROM users WHERE id = $1 FOR UPDATE', [id]);
      if (user.rows[0]?.role === 'BOTH') await assertNoOpenPurchases(tx, id);
    }

    let portfolioDocId = null;
    if (payload.showcase !== undefined) {
      const doc = await ArtistShowcase.findOneAndUpdate(
        { postgresUserId: id },
        { $set: payload.showcase },
        { upsert: true, returnDocument: 'after', runValidators: true, setDefaultsOnInsert: true },
      );
      portfolioDocId = String(doc._id);
    }

    await tx.query(UPDATE_PROFILE_SQL, [
      id,
      payload.bio ?? null,
      payload.acceptingCommissions ?? null,
      payload.defaultUpdateDays ?? null,
      payload.gracePeriodDays ?? null,
      portfolioDocId,
      payload.commissionCap !== undefined, // false: leave the auto-close limit as it is
      payload.commissionCap ?? null, // null turns auto-close off
    ]);

    // Seller-only switch: only ever between ARTIST and BOTH (never touches ADMIN).
    // Existing orders are unaffected; ARTIST accounts just can't place new ones.
    if (payload.sellerOnly !== undefined) {
      const switched = await tx.query(
        "UPDATE users SET role = $2 WHERE id = $1 AND role IN ('ARTIST', 'BOTH')",
        [id, sellingRole(payload.sellerOnly)],
      );
      if (switched.rowCount === 0) throw forbidden('Only artist accounts can switch seller-only mode.');
    }
  });

  return getArtistById(id);
}

// ---------------------------------------------------------------------------
// POST /api/tiers — commission tier creation
// ---------------------------------------------------------------------------

/**
 * `artist_id` comes only from the authenticated caller. The INSERT ... SELECT
 * succeeds only when that caller has an artist profile, in one atomic
 * statement (no check-then-insert race).
 */
export async function createTier(artistId, payload) {
  const id = artistId.toLowerCase();

  if (payload.updateIntervalDays > payload.estimatedTurnaroundDays) {
    throw validationError([
      { field: 'updateIntervalDays', issue: 'Must be less than or equal to estimatedTurnaroundDays' },
    ]);
  }

  const { rows } = await query(
    `INSERT INTO commission_tiers (
       artist_id, title, description, medium_summary, base_price_cents,
       estimated_turnaround_days, update_interval_days, max_revisions, is_active
     )
     SELECT ap.user_id, $2, $3, $4, $5, $6, $7, $8, $9
       FROM artist_profiles ap
      WHERE ap.user_id = $1
     RETURNING id, artist_id, title, description, medium_summary, base_price_cents,
               estimated_turnaround_days, update_interval_days, max_revisions,
               is_active, created_at, updated_at`,
    [
      id,
      payload.title.trim(),
      payload.description.trim(),
      payload.mediumSummary.trim(),
      payload.basePriceCents,
      payload.estimatedTurnaroundDays,
      payload.updateIntervalDays,
      payload.maxRevisions ?? 2,
      payload.isActive ?? true,
    ],
  );
  if (rows.length === 0) {
    throw forbidden('Create an artist profile before adding commission tiers.');
  }
  return serializeTier(rows[0]);
}
