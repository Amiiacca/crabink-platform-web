-- ============================================================================
-- CrabInk: Crab Court refunds in the funds ledger + COMPLETED-only asset gate
-- File: db/migrations/007_dispute_refunds_and_asset_gate.sql
-- Depends on: 001 (commission_orders, order_deliverables, view),
--             004 (view columns), 005 (user_wallets, wallet_transactions)
--
-- Constitution Compliance:
--   - 3NF: a refund is one more ledger row per party, not a new table. How a
--     stage was paid is already stored once, on its PAYMENT row
--     (`method` = 'CARD' | 'ACCOUNT_FUNDS'), so it is not copied anywhere.
--     A REFUND row's balance effect follows from its method, like every other
--     ledger row (see 005):
--       buyer  REFUND, method 'ACCOUNT_FUNDS' → +amount (back to the balance)
--       buyer  REFUND, method 'CARD'          →  0      (back to the card)
--       artist REFUND, method NULL            → −amount (taken back)
--   - Balances only change in the same BEGIN ... COMMIT transaction that writes
--     these rows (disputeService.resolveOrderDispute), with both wallet rows
--     locked FOR UPDATE; chk_user_wallets_balance_nonnegative still applies.
--   - Final assets: the client/admin view now unlocks only when the order is
--     COMPLETED as well as final_paid (defense in depth for DISPUTED/CANCELLED).
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. wallet_transactions: allow REFUND entries
-- ----------------------------------------------------------------------------
ALTER TABLE wallet_transactions DROP CONSTRAINT chk_wallet_transactions_kind;
ALTER TABLE wallet_transactions ADD CONSTRAINT chk_wallet_transactions_kind
  CHECK (kind IN ('TOP_UP', 'PAYMENT', 'PAYOUT', 'REFUND'));

ALTER TABLE wallet_transactions DROP CONSTRAINT chk_wallet_transactions_shape;
ALTER TABLE wallet_transactions ADD CONSTRAINT chk_wallet_transactions_shape CHECK (
  (kind = 'TOP_UP'  AND order_id IS NULL     AND stage IS NULL     AND method = 'CARD'
                    AND amount_cents BETWEEN 100 AND 100000) OR
  (kind = 'PAYMENT' AND order_id IS NOT NULL AND stage IS NOT NULL AND method IS NOT NULL) OR
  (kind = 'PAYOUT'  AND order_id IS NOT NULL AND stage IS NOT NULL AND method IS NULL) OR
  -- method set: the buyer's refund and where it went; NULL: the artist's side
  (kind = 'REFUND'  AND order_id IS NOT NULL AND stage IS NOT NULL)
);

-- Each order stage is paid, paid out and refunded at most once per party.
-- (A refund writes two REFUND rows for the same stage: buyer and artist.)
DROP INDEX uq_wallet_transactions_order_stage_kind;
CREATE UNIQUE INDEX uq_wallet_transactions_order_stage_kind
  ON wallet_transactions (order_id, stage, kind, user_id)
  WHERE order_id IS NOT NULL;

-- ----------------------------------------------------------------------------
-- 2. v_client_order_deliverables: unlock only for COMPLETED + final_paid
--    (same columns in the same order as 004; only the gate changes)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE VIEW v_client_order_deliverables AS
SELECT
  d.id,
  d.order_id,
  d.uploaded_by_artist_id,
  d.watermark_preview_url,
  (o.final_paid AND o.status = 'COMPLETED') AS unlocked,
  CASE
    WHEN o.final_paid AND o.status = 'COMPLETED' THEN d.final_asset_key
    ELSE NULL
  END AS final_asset_key,
  CASE
    WHEN o.final_paid AND o.status = 'COMPLETED' THEN d.final_file_sha256
    ELSE NULL
  END AS final_file_sha256,
  d.released_at,
  d.created_at,
  d.updated_at,
  CASE
    WHEN o.final_paid AND o.status = 'COMPLETED' THEN d.final_asset_url
    ELSE NULL
  END AS final_asset_url,
  CASE
    WHEN o.final_paid AND o.status = 'COMPLETED' THEN (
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
