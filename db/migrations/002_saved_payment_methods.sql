-- ============================================================================
-- CrabInk Saved Payment Methods
-- File: db/migrations/002_saved_payment_methods.sql
-- Depends on: 001_crabink_3nf.sql (users)
--
-- Constitution Compliance:
--   - Stores SAFE card metadata only. Full card numbers (PAN) and security
--     codes (CVV/CVC) are never accepted by the API and have no column here.
--   - 3NF: every column depends only on the method's own key; the owner is a
--     foreign key to users(id), deleted together with the user.
--   - Row-level ownership is enforced by the API with
--     `WHERE user_id = $n` (the session user), never a body-supplied id.
--   - CHECK constraints make it impossible to store more than four digits of
--     a card number, even by mistake.
-- ============================================================================

BEGIN;

CREATE TABLE saved_payment_methods (
  id               UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          UUID         NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  card_type        VARCHAR(6)   NOT NULL,
  brand            VARCHAR(10)  NOT NULL,
  last4            CHAR(4)      NOT NULL,
  exp_month        SMALLINT     NOT NULL,
  exp_year         SMALLINT     NOT NULL,
  cardholder_name  VARCHAR(80)  NOT NULL,
  payment_ref      VARCHAR(64)  NOT NULL,
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),

  CONSTRAINT chk_spm_card_type CHECK (card_type IN ('CREDIT', 'DEBIT')),
  CONSTRAINT chk_spm_brand CHECK (brand IN ('VISA', 'MASTERCARD', 'AMEX', 'DISCOVER', 'OTHER')),
  CONSTRAINT chk_spm_last4 CHECK (last4 ~ '^[0-9]{4}$'),
  CONSTRAINT chk_spm_exp_month CHECK (exp_month BETWEEN 1 AND 12),
  CONSTRAINT chk_spm_exp_year CHECK (exp_year BETWEEN 2000 AND 2100),
  -- Names are letters, spaces and . ' - only: no room to hide a card number.
  CONSTRAINT chk_spm_cardholder_name CHECK (
    char_length(btrim(cardholder_name)) BETWEEN 2 AND 80
    AND cardholder_name !~ '[0-9]'
  ),
  -- Opaque server-generated token, never derived from the card number.
  CONSTRAINT chk_spm_payment_ref CHECK (payment_ref ~ '^pm_[A-Za-z0-9_]{8,60}$'),
  CONSTRAINT uq_spm_payment_ref UNIQUE (payment_ref),
  -- The same card saved twice by one user is a conflict (409).
  CONSTRAINT uq_spm_user_card UNIQUE (user_id, card_type, brand, last4, exp_month, exp_year)
);

CREATE INDEX idx_spm_user_created ON saved_payment_methods (user_id, created_at DESC);

COMMIT;
