-- ============================================================================
-- CrabInk: account funds ("My Funds"), payouts ledger, per-user order archive
-- File: db/migrations/005_account_funds_and_order_archive.sql
-- Depends on: 001_crabink_3nf.sql (users, commission_orders)
--
-- Constitution Compliance:
--   - 3NF: a balance row per user (user_wallets), one ledger row per money
--     movement (wallet_transactions), one row per (order, user) for that
--     user's own archive/delete choice (order_user_states). Piece titles and
--     counterparty names are joined from commission_orders / commission_tiers
--     / users, never copied; the balance effect of an entry follows from its
--     kind and method, so it is not stored.
--   - Integer cents only, with CHECK constraints and foreign keys throughout.
--   - Financial history is kept: ledger rows RESTRICT deletion of the users and
--     orders they refer to. The application changes balances and writes ledger
--     rows in the same BEGIN ... COMMIT transaction as the order change.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. user_wallets: the authoritative in-app balance (row created on first use)
-- ----------------------------------------------------------------------------
CREATE TABLE user_wallets (
  user_id        UUID        PRIMARY KEY,
  balance_cents  BIGINT      NOT NULL DEFAULT 0,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT fk_user_wallets_user
    FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE RESTRICT,
  CONSTRAINT chk_user_wallets_balance_nonnegative CHECK (balance_cents >= 0)
);

CREATE TRIGGER trg_user_wallets_updated_at
  BEFORE UPDATE ON user_wallets
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

-- ----------------------------------------------------------------------------
-- 2. wallet_transactions: append-only ledger of top-ups, payments and payouts
--    TOP_UP  (+amount)  funds added by the user (demo card)
--    PAYMENT (-amount with ACCOUNT_FUNDS, 0 by CARD) the user paid an order stage
--    PAYOUT  (+amount)  the artist was credited for a paid order stage
-- ----------------------------------------------------------------------------
CREATE TABLE wallet_transactions (
  id                 UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            UUID         NOT NULL,
  kind               VARCHAR(16)  NOT NULL,
  stage              VARCHAR(8),
  method             VARCHAR(16),
  amount_cents       INTEGER      NOT NULL,
  order_id           UUID,
  payment_reference  VARCHAR(128),
  created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),

  CONSTRAINT fk_wallet_transactions_user
    FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE RESTRICT,
  CONSTRAINT fk_wallet_transactions_order
    FOREIGN KEY (order_id) REFERENCES commission_orders (id) ON DELETE RESTRICT,
  CONSTRAINT chk_wallet_transactions_kind CHECK (kind IN ('TOP_UP', 'PAYMENT', 'PAYOUT')),
  CONSTRAINT chk_wallet_transactions_stage CHECK (stage IS NULL OR stage IN ('DEPOSIT', 'FINAL')),
  CONSTRAINT chk_wallet_transactions_method CHECK (method IS NULL OR method IN ('CARD', 'ACCOUNT_FUNDS')),
  CONSTRAINT chk_wallet_transactions_amount CHECK (amount_cents > 0),
  CONSTRAINT chk_wallet_transactions_shape CHECK (
    (kind = 'TOP_UP'  AND order_id IS NULL     AND stage IS NULL     AND method = 'CARD'
                      AND amount_cents BETWEEN 100 AND 100000) OR
    (kind = 'PAYMENT' AND order_id IS NOT NULL AND stage IS NOT NULL AND method IS NOT NULL) OR
    (kind = 'PAYOUT'  AND order_id IS NOT NULL AND stage IS NOT NULL AND method IS NULL)
  ),
  CONSTRAINT chk_wallet_transactions_reference CHECK (
    payment_reference IS NULL OR char_length(payment_reference) BETWEEN 4 AND 128
  )
);

-- Each order stage is paid (and paid out) at most once.
CREATE UNIQUE INDEX uq_wallet_transactions_order_stage_kind
  ON wallet_transactions (order_id, stage, kind)
  WHERE order_id IS NOT NULL;
CREATE INDEX idx_wallet_transactions_user_created
  ON wallet_transactions (user_id, created_at DESC, id);

-- ----------------------------------------------------------------------------
-- 3. order_user_states: a participant's own archive / delete choice
--    (the other party's view of the order is unaffected)
-- ----------------------------------------------------------------------------
CREATE TABLE order_user_states (
  order_id    UUID        NOT NULL,
  user_id     UUID        NOT NULL,
  state       VARCHAR(16) NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT pk_order_user_states PRIMARY KEY (order_id, user_id),
  CONSTRAINT fk_order_user_states_order
    FOREIGN KEY (order_id) REFERENCES commission_orders (id) ON DELETE CASCADE,
  CONSTRAINT fk_order_user_states_user
    FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT chk_order_user_states_state CHECK (state IN ('ARCHIVED', 'DELETED'))
);

CREATE INDEX idx_order_user_states_user_state
  ON order_user_states (user_id, state);

CREATE TRIGGER trg_order_user_states_updated_at
  BEFORE UPDATE ON order_user_states
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

COMMIT;
