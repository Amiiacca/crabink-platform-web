-- ============================================================================
-- CrabInk: artist auto-close limit ("take at most N open commissions")
-- File: db/migrations/006_artist_commission_cap.sql
-- Depends on: 001_crabink_3nf.sql (artist_profiles, commission_orders)
--
-- Constitution Compliance:
--   - 3NF: the limit is a single fact about the artist, so it lives on
--     artist_profiles (NULL = auto-close off). Whether the artist is open right
--     now is NOT stored: it is derived on every read as
--       accepting_commissions AND (commission_cap IS NULL
--                                  OR open orders < commission_cap)
--     where open orders = commission_orders not COMPLETED / CANCELLED. A stored
--     "auto-closed" flag would duplicate that and could drift; deriving it means
--     availability closes at the limit and reopens by itself as orders finish.
--   - CHECK constraint keeps the limit within 1..100.
--   - Order creation locks the artist_profiles row FOR UPDATE while counting
--     open orders (application side, in the same transaction as the INSERT), so
--     concurrent orders can never overshoot the limit.
-- ============================================================================

BEGIN;

ALTER TABLE artist_profiles
  ADD COLUMN commission_cap SMALLINT;

ALTER TABLE artist_profiles
  ADD CONSTRAINT chk_artist_profiles_commission_cap CHECK (
    commission_cap IS NULL OR commission_cap BETWEEN 1 AND 100
  );

-- Counting an artist's open orders (cap checks, artist pages and listings)
-- reads only this small partial index.
CREATE INDEX idx_commission_orders_artist_open
  ON commission_orders (artist_id)
  WHERE status NOT IN ('COMPLETED', 'CANCELLED');

COMMIT;
