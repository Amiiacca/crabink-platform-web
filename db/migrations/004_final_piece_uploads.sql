-- ============================================================================
-- CrabInk: uploaded final pieces, watermarked previews and link fallback
-- File: db/migrations/004_final_piece_uploads.sql
-- Depends on: 001_crabink_3nf.sql (order_deliverables, v_client_order_deliverables)
--
-- Constitution Compliance:
--   - 3NF: an uploaded final file lives in its own table keyed by its
--     deliverable (1:1). Its checksum stays in the existing
--     order_deliverables.final_file_sha256 column, so nothing is stored twice.
--   - Asset Gate: the bytes are never part of any view or list query. The
--     client-facing view now also NULLs the private link and the file
--     metadata until commission_orders.final_paid = TRUE.
--   - CHECK constraints bound every new column: allowed image types only,
--     at most 8 MiB, byte_size must match the stored bytes, links must be
--     https://, previews must be http(s) or a bounded raster data:image URL.
-- ============================================================================

BEGIN;

-- Watermarked previews may now be uploaded (the web app generates them in the
-- browser from the final artwork, like sketch previews).
ALTER TABLE order_deliverables DROP CONSTRAINT chk_order_deliverables_watermark_url;
ALTER TABLE order_deliverables ADD CONSTRAINT chk_order_deliverables_watermark_url CHECK (
  char_length(watermark_preview_url) <= 300000
  AND (
    watermark_preview_url ~ '^https?://'
    OR watermark_preview_url ~ '^data:image/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$'
  )
);

-- Link fallback: a private https address of the final file.
ALTER TABLE order_deliverables ADD COLUMN final_asset_url TEXT;
ALTER TABLE order_deliverables ADD CONSTRAINT chk_order_deliverables_final_asset_url CHECK (
  final_asset_url IS NULL
  OR (final_asset_url ~ '^https://' AND char_length(final_asset_url) <= 2048)
);

-- Uploaded final artwork, stored privately (never selected by list or view queries).
CREATE TABLE order_deliverable_files (
  deliverable_id  UUID         PRIMARY KEY,
  mime_type       VARCHAR(16)  NOT NULL,
  byte_size       INTEGER      NOT NULL,
  width           INTEGER      NOT NULL,
  height          INTEGER      NOT NULL,
  content         BYTEA        NOT NULL,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),

  CONSTRAINT fk_order_deliverable_files_deliverable
    FOREIGN KEY (deliverable_id) REFERENCES order_deliverables (id) ON DELETE CASCADE,
  CONSTRAINT chk_order_deliverable_files_mime CHECK (
    mime_type IN ('image/png', 'image/jpeg', 'image/webp', 'image/gif')
  ),
  CONSTRAINT chk_order_deliverable_files_size CHECK (
    byte_size BETWEEN 1 AND 8388608
    AND octet_length(content) = byte_size
  ),
  CONSTRAINT chk_order_deliverable_files_dimensions CHECK (
    width BETWEEN 1 AND 65535 AND height BETWEEN 1 AND 65535
  )
);

-- The client-facing view gates the new fields exactly like final_asset_key.
-- (CREATE OR REPLACE VIEW may only add columns at the end.)
CREATE OR REPLACE VIEW v_client_order_deliverables AS
SELECT
  d.id,
  d.order_id,
  d.uploaded_by_artist_id,
  d.watermark_preview_url,
  o.final_paid AS unlocked,
  CASE
    WHEN o.final_paid THEN d.final_asset_key
    ELSE NULL
  END AS final_asset_key,
  CASE
    WHEN o.final_paid THEN d.final_file_sha256
    ELSE NULL
  END AS final_file_sha256,
  d.released_at,
  d.created_at,
  d.updated_at,
  CASE
    WHEN o.final_paid THEN d.final_asset_url
    ELSE NULL
  END AS final_asset_url,
  CASE
    WHEN o.final_paid THEN (
      SELECT json_build_object('mimeType', f.mime_type, 'byteSize', f.byte_size,
                               'width', f.width, 'height', f.height)
        FROM order_deliverable_files f
       WHERE f.deliverable_id = d.id
    )
    ELSE NULL
  END AS final_file
FROM order_deliverables d
JOIN commission_orders o ON o.id = d.order_id;

COMMIT;
