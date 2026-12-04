-- ============================================================================
-- CrabInk: reference pictures, uploaded previews and the one-revision minimum
-- File: db/migrations/003_sketch_first_reference_images.sql
-- Depends on: 001_crabink_3nf.sql (order_updates, commission_tiers)
--
-- Constitution Compliance:
--   - 3NF: a revision note's reference pictures live in their own table, one
--     row per picture, keyed by (update_id, position). Nothing repeats: the
--     order, author and type stay on order_updates.
--   - At most 5 pictures per update is enforced by the database itself:
--     position is 0..4 and unique per update.
--   - Only https:// addresses or base64 data:image URLs of the four allowed
--     types can be stored, capped at 300000 characters (the API checks the
--     decoded bytes too).
--   - Every tier offers at least one revision. Existing tiers that offered
--     none are raised to one before the stricter CHECK is added. Orders keep
--     their snapshotted max_revisions_allowed (0..20), so past terms are
--     unchanged.
--   - The sketch-first workflow (sketch before deposit, deposit moves the
--     order straight to IN_PROGRESS) fits the existing status invariants and
--     needs no schema change.
-- ============================================================================

BEGIN;

-- Uploaded previews (e.g. the watermarked, downsized initial sketch).
ALTER TABLE order_updates DROP CONSTRAINT chk_order_updates_preview_url;
ALTER TABLE order_updates ADD CONSTRAINT chk_order_updates_preview_url CHECK (
  preview_asset_url IS NULL
  OR (
    char_length(preview_asset_url) <= 300000
    AND (
      preview_asset_url ~ '^https?://'
      OR preview_asset_url ~ '^data:image/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$'
    )
  )
);

CREATE TABLE order_update_images (
  id          UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  update_id   UUID         NOT NULL,
  position    SMALLINT     NOT NULL,
  image_src   TEXT         NOT NULL,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),

  CONSTRAINT fk_order_update_images_update
    FOREIGN KEY (update_id) REFERENCES order_updates (id) ON DELETE CASCADE,
  CONSTRAINT uq_order_update_images_position UNIQUE (update_id, position),
  CONSTRAINT chk_order_update_images_position CHECK (position BETWEEN 0 AND 4),
  CONSTRAINT chk_order_update_images_src CHECK (
    char_length(image_src) <= 300000
    AND (
      image_src ~ '^https://'
      OR image_src ~ '^data:image/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$'
    )
  )
);

-- Every tier includes at least one revision.
UPDATE commission_tiers SET max_revisions = 1 WHERE max_revisions < 1;
ALTER TABLE commission_tiers DROP CONSTRAINT chk_commission_tiers_max_revisions;
ALTER TABLE commission_tiers ADD CONSTRAINT chk_commission_tiers_max_revisions CHECK (
  max_revisions BETWEEN 1 AND 20
);
ALTER TABLE commission_tiers ALTER COLUMN max_revisions SET DEFAULT 2;

COMMIT;
