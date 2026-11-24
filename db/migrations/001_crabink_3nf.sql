-- ============================================================================
-- CrabInk 3NF Relational Schema Migration
-- File: db/migrations/001_crabink_3nf.sql
-- Target: PostgreSQL 13+ (native gen_random_uuid(), stored generated tsvector)
--
-- Constitution Compliance:
--   - Authoritative source of truth for users, artist profiles, tiers,
--     commission orders, updates, deliverables, and disputes.
--   - Explicit FOREIGN KEY constraints, CHECK constraints, and GIN FTS indexes.
--   - Enforces bcrypt password hash format with cost >= 12.
--   - Enforces integer-cent pricing invariants and order state-flag integrity.
-- ============================================================================

BEGIN;

-- Optional extension fallback if running on PostgreSQL < 13:
-- CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ----------------------------------------------------------------------------
-- Shared trigger function to maintain updated_at timestamps
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at := NOW();
  RETURN NEW;
END;
$$;

-- ----------------------------------------------------------------------------
-- 1. users
-- ----------------------------------------------------------------------------
CREATE TABLE users (
  id             UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  email          VARCHAR(255) NOT NULL,
  username       VARCHAR(50)  NOT NULL,
  display_name   VARCHAR(100) NOT NULL,
  password_hash  VARCHAR(255) NOT NULL,
  role           VARCHAR(16)  NOT NULL DEFAULT 'CLIENT',
  is_active      BOOLEAN      NOT NULL DEFAULT TRUE,
  created_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),

  -- Stored generated search vector for artist/user discovery
  search_vector  TSVECTOR GENERATED ALWAYS AS (
    setweight(to_tsvector('english', COALESCE(display_name, '')), 'A') ||
    setweight(to_tsvector('english', COALESCE(username, '')), 'B')
  ) STORED,

  CONSTRAINT uq_users_email UNIQUE (email),
  CONSTRAINT uq_users_username UNIQUE (username),
  CONSTRAINT chk_users_email_canonical CHECK (
    email = LOWER(TRIM(email))
    AND email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'
  ),
  CONSTRAINT chk_users_username_format CHECK (
    char_length(username) BETWEEN 3 AND 50
    AND username ~ '^[a-zA-Z0-9_.-]+$'
  ),
  CONSTRAINT chk_users_display_name_nonempty CHECK (
    char_length(TRIM(display_name)) >= 1
  ),
  -- Enforces Constitution Rule 4: bcrypt hash with cost factor >= 12
  CONSTRAINT chk_users_password_bcrypt_cost12 CHECK (
    password_hash ~ '^\$2[aby]\$(1[2-9]|[2-9][0-9])\$[./A-Za-z0-9]{53}$'
  ),
  CONSTRAINT chk_users_role CHECK (
    role IN ('CLIENT', 'ARTIST', 'BOTH', 'ADMIN')
  )
);

CREATE UNIQUE INDEX uq_users_username_lower ON users (LOWER(username));
CREATE INDEX idx_users_role ON users (role) WHERE is_active = TRUE;
CREATE INDEX idx_users_search_gin ON users USING GIN (search_vector);

CREATE TRIGGER trg_users_updated_at
  BEFORE UPDATE ON users
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

-- ----------------------------------------------------------------------------
-- 2. artist_profiles (1:1 3NF subtype extension of users)
-- ----------------------------------------------------------------------------
CREATE TABLE artist_profiles (
  user_id                UUID        PRIMARY KEY,
  bio                    TEXT        NOT NULL DEFAULT '',
  accepting_commissions  BOOLEAN     NOT NULL DEFAULT TRUE,
  default_update_days    SMALLINT    NOT NULL DEFAULT 7,
  grace_period_days      SMALLINT    NOT NULL DEFAULT 3,
  completed_orders_count INTEGER     NOT NULL DEFAULT 0,
  portfolio_doc_id       VARCHAR(24),
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  search_vector          TSVECTOR GENERATED ALWAYS AS (
    to_tsvector('english', COALESCE(bio, ''))
  ) STORED,

  CONSTRAINT fk_artist_profiles_user
    FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT uq_artist_profiles_portfolio_doc_id UNIQUE (portfolio_doc_id),
  CONSTRAINT chk_artist_profiles_bio_length CHECK (
    char_length(bio) <= 4000
  ),
  CONSTRAINT chk_artist_profiles_default_update_days CHECK (
    default_update_days BETWEEN 1 AND 90
  ),
  CONSTRAINT chk_artist_profiles_grace_period_days CHECK (
    grace_period_days BETWEEN 0 AND 30
  ),
  CONSTRAINT chk_artist_profiles_completed_count CHECK (
    completed_orders_count >= 0
  ),
  CONSTRAINT chk_artist_profiles_portfolio_doc_objectid CHECK (
    portfolio_doc_id IS NULL OR portfolio_doc_id ~ '^[0-9a-fA-F]{24}$'
  )
);

CREATE INDEX idx_artist_profiles_accepting
  ON artist_profiles (accepting_commissions, completed_orders_count DESC)
  WHERE accepting_commissions = TRUE;
CREATE INDEX idx_artist_profiles_search_gin
  ON artist_profiles USING GIN (search_vector);

CREATE TRIGGER trg_artist_profiles_updated_at
  BEFORE UPDATE ON artist_profiles
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

-- ----------------------------------------------------------------------------
-- 3. commission_tiers (Artist-defined commission offerings)
-- ----------------------------------------------------------------------------
CREATE TABLE commission_tiers (
  id                        UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  artist_id                 UUID         NOT NULL,
  title                     VARCHAR(120) NOT NULL,
  description               TEXT         NOT NULL,
  medium_summary            VARCHAR(255) NOT NULL,
  base_price_cents          INTEGER      NOT NULL,
  estimated_turnaround_days SMALLINT     NOT NULL,
  update_interval_days      SMALLINT     NOT NULL,
  max_revisions             SMALLINT     NOT NULL DEFAULT 2,
  is_active                 BOOLEAN      NOT NULL DEFAULT TRUE,
  created_at                TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at                TIMESTAMPTZ  NOT NULL DEFAULT NOW(),

  search_vector             TSVECTOR GENERATED ALWAYS AS (
    setweight(to_tsvector('english', COALESCE(title, '')), 'A') ||
    setweight(to_tsvector('english', COALESCE(medium_summary, '')), 'B') ||
    setweight(to_tsvector('english', COALESCE(description, '')), 'C')
  ) STORED,

  CONSTRAINT fk_commission_tiers_artist
    FOREIGN KEY (artist_id) REFERENCES artist_profiles (user_id) ON DELETE CASCADE,
  CONSTRAINT chk_commission_tiers_title CHECK (
    char_length(TRIM(title)) >= 2
  ),
  CONSTRAINT chk_commission_tiers_description CHECK (
    char_length(TRIM(description)) >= 1 AND char_length(description) <= 4000
  ),
  CONSTRAINT chk_commission_tiers_medium_summary CHECK (
    char_length(TRIM(medium_summary)) >= 2
  ),
  CONSTRAINT chk_commission_tiers_price_cents CHECK (
    base_price_cents BETWEEN 100 AND 100000000
  ),
  CONSTRAINT chk_commission_tiers_turnaround CHECK (
    estimated_turnaround_days BETWEEN 1 AND 365
  ),
  CONSTRAINT chk_commission_tiers_update_interval CHECK (
    update_interval_days BETWEEN 1 AND 90
    AND update_interval_days <= estimated_turnaround_days
  ),
  CONSTRAINT chk_commission_tiers_max_revisions CHECK (
    max_revisions BETWEEN 0 AND 20
  )
);

CREATE INDEX idx_commission_tiers_artist_active
  ON commission_tiers (artist_id, is_active);
CREATE INDEX idx_commission_tiers_active_price
  ON commission_tiers (base_price_cents)
  WHERE is_active = TRUE;
CREATE INDEX idx_commission_tiers_search_gin
  ON commission_tiers USING GIN (search_vector);

CREATE TRIGGER trg_commission_tiers_updated_at
  BEFORE UPDATE ON commission_tiers
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

-- ----------------------------------------------------------------------------
-- 4. commission_orders (Authoritative contract & financial state)
--    Contract terms are snapshotted per order at booking time so later edits
--    to commission_tiers never mutate active/historical contracts (valid 3NF).
-- ----------------------------------------------------------------------------
CREATE TABLE commission_orders (
  id                        UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id                 UUID        NOT NULL,
  artist_id                 UUID        NOT NULL,
  tier_id                   UUID        NOT NULL,
  brief_summary             TEXT        NOT NULL,
  agreed_price_cents        INTEGER     NOT NULL,
  deposit_amount_cents      INTEGER     NOT NULL,
  final_amount_cents        INTEGER     NOT NULL,
  estimated_turnaround_days SMALLINT    NOT NULL,
  update_interval_days      SMALLINT    NOT NULL,
  max_revisions_allowed     SMALLINT    NOT NULL DEFAULT 2,
  status                    VARCHAR(32) NOT NULL DEFAULT 'PENDING_DEPOSIT',
  deposit_paid              BOOLEAN     NOT NULL DEFAULT FALSE,
  deposit_paid_at           TIMESTAMPTZ,
  final_paid                BOOLEAN     NOT NULL DEFAULT FALSE,
  final_paid_at             TIMESTAMPTZ,
  sketch_approved           BOOLEAN     NOT NULL DEFAULT FALSE,
  sketch_approved_at        TIMESTAMPTZ,
  revisions_used            SMALLINT    NOT NULL DEFAULT 0,
  next_update_due_at        TIMESTAMPTZ,
  target_completion_at      TIMESTAMPTZ,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  search_vector             TSVECTOR GENERATED ALWAYS AS (
    to_tsvector('english', COALESCE(brief_summary, ''))
  ) STORED,

  CONSTRAINT fk_commission_orders_client
    FOREIGN KEY (client_id) REFERENCES users (id) ON DELETE RESTRICT,
  CONSTRAINT fk_commission_orders_artist
    FOREIGN KEY (artist_id) REFERENCES artist_profiles (user_id) ON DELETE RESTRICT,
  CONSTRAINT fk_commission_orders_tier
    FOREIGN KEY (tier_id) REFERENCES commission_tiers (id) ON DELETE RESTRICT,

  CONSTRAINT chk_commission_orders_no_self_hire CHECK (
    client_id <> artist_id
  ),
  CONSTRAINT chk_commission_orders_brief_length CHECK (
    char_length(TRIM(brief_summary)) BETWEEN 10 AND 5000
  ),
  CONSTRAINT chk_commission_orders_price_positive CHECK (
    agreed_price_cents >= 100
    AND deposit_amount_cents > 0
    AND final_amount_cents > 0
  ),
  CONSTRAINT chk_commission_orders_price_split CHECK (
    deposit_amount_cents + final_amount_cents = agreed_price_cents
  ),
  CONSTRAINT chk_commission_orders_turnaround CHECK (
    estimated_turnaround_days BETWEEN 1 AND 365
  ),
  CONSTRAINT chk_commission_orders_update_interval CHECK (
    update_interval_days BETWEEN 1 AND 90
    AND update_interval_days <= estimated_turnaround_days
  ),
  CONSTRAINT chk_commission_orders_revisions CHECK (
    max_revisions_allowed BETWEEN 0 AND 20
    AND revisions_used >= 0
    AND revisions_used <= max_revisions_allowed
  ),
  CONSTRAINT chk_commission_orders_status CHECK (
    status IN (
      'PENDING_DEPOSIT',
      'SKETCH_REVIEW',
      'IN_PROGRESS',
      'AWAITING_FINAL_PAYMENT',
      'COMPLETED',
      'DISPUTED',
      'CANCELLED'
    )
  ),
  -- Financial & milestone flag consistency invariants
  CONSTRAINT chk_commission_orders_final_requires_deposit CHECK (
    NOT final_paid OR deposit_paid
  ),
  CONSTRAINT chk_commission_orders_sketch_requires_deposit CHECK (
    NOT sketch_approved OR deposit_paid
  ),
  CONSTRAINT chk_commission_orders_paid_timestamps CHECK (
    (deposit_paid OR deposit_paid_at IS NULL)
    AND (final_paid OR final_paid_at IS NULL)
    AND (sketch_approved OR sketch_approved_at IS NULL)
  ),
  CONSTRAINT chk_commission_orders_status_invariants CHECK (
    (status = 'PENDING_DEPOSIT'        AND NOT deposit_paid AND NOT sketch_approved AND NOT final_paid) OR
    (status = 'SKETCH_REVIEW'          AND deposit_paid     AND NOT final_paid) OR
    (status = 'IN_PROGRESS'            AND deposit_paid     AND sketch_approved     AND NOT final_paid) OR
    (status = 'AWAITING_FINAL_PAYMENT' AND deposit_paid     AND sketch_approved     AND NOT final_paid) OR
    (status = 'COMPLETED'              AND deposit_paid     AND sketch_approved     AND final_paid) OR
    (status IN ('DISPUTED', 'CANCELLED'))
  ),
  CONSTRAINT chk_commission_orders_target_after_created CHECK (
    target_completion_at IS NULL OR target_completion_at >= created_at
  )
);

CREATE INDEX idx_commission_orders_client
  ON commission_orders (client_id, created_at DESC);
CREATE INDEX idx_commission_orders_artist
  ON commission_orders (artist_id, status, created_at DESC);
CREATE INDEX idx_commission_orders_tier
  ON commission_orders (tier_id);
CREATE INDEX idx_commission_orders_next_update_due
  ON commission_orders (next_update_due_at)
  WHERE status IN ('SKETCH_REVIEW', 'IN_PROGRESS');
CREATE INDEX idx_commission_orders_search_gin
  ON commission_orders USING GIN (search_vector);

CREATE TRIGGER trg_commission_orders_updated_at
  BEFORE UPDATE ON commission_orders
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

-- ----------------------------------------------------------------------------
-- 5. order_updates (Unlimited WIP / sketch / bonus / revision timeline)
-- ----------------------------------------------------------------------------
CREATE TABLE order_updates (
  id                UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id          UUID        NOT NULL,
  author_id         UUID        NOT NULL,
  update_type       VARCHAR(24) NOT NULL,
  notes             TEXT        NOT NULL,
  preview_asset_url TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  search_vector     TSVECTOR GENERATED ALWAYS AS (
    to_tsvector('english', COALESCE(notes, ''))
  ) STORED,

  CONSTRAINT fk_order_updates_order
    FOREIGN KEY (order_id) REFERENCES commission_orders (id) ON DELETE CASCADE,
  CONSTRAINT fk_order_updates_author
    FOREIGN KEY (author_id) REFERENCES users (id) ON DELETE RESTRICT,
  CONSTRAINT chk_order_updates_type CHECK (
    update_type IN ('SKETCH', 'WIP_PROGRESS', 'BONUS_WIP', 'REVISION_NOTE')
  ),
  CONSTRAINT chk_order_updates_notes CHECK (
    char_length(TRIM(notes)) >= 1 AND char_length(notes) <= 5000
  ),
  CONSTRAINT chk_order_updates_preview_url CHECK (
    preview_asset_url IS NULL OR preview_asset_url ~ '^https?://'
  )
);

CREATE INDEX idx_order_updates_order_created
  ON order_updates (order_id, created_at ASC);
CREATE INDEX idx_order_updates_author
  ON order_updates (author_id);
CREATE INDEX idx_order_updates_search_gin
  ON order_updates USING GIN (search_vector);

-- ----------------------------------------------------------------------------
-- 6. order_deliverables (1:1 per order; final_asset_key gated on final_paid)
-- ----------------------------------------------------------------------------
CREATE TABLE order_deliverables (
  id                    UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id              UUID         NOT NULL,
  uploaded_by_artist_id UUID         NOT NULL,
  watermark_preview_url TEXT         NOT NULL,
  final_asset_key       VARCHAR(512) NOT NULL,
  final_file_sha256     CHAR(64),
  released_at           TIMESTAMPTZ,
  created_at            TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ  NOT NULL DEFAULT NOW(),

  CONSTRAINT uq_order_deliverables_order_id UNIQUE (order_id),
  CONSTRAINT fk_order_deliverables_order
    FOREIGN KEY (order_id) REFERENCES commission_orders (id) ON DELETE CASCADE,
  CONSTRAINT fk_order_deliverables_artist
    FOREIGN KEY (uploaded_by_artist_id) REFERENCES artist_profiles (user_id) ON DELETE RESTRICT,
  CONSTRAINT chk_order_deliverables_watermark_url CHECK (
    watermark_preview_url ~ '^https?://'
  ),
  CONSTRAINT chk_order_deliverables_final_asset_key CHECK (
    char_length(TRIM(final_asset_key)) >= 3
    AND final_asset_key !~ '\.\.'
  ),
  CONSTRAINT chk_order_deliverables_sha256 CHECK (
    final_file_sha256 IS NULL OR final_file_sha256 ~ '^[0-9a-fA-F]{64}$'
  )
);

CREATE INDEX idx_order_deliverables_artist
  ON order_deliverables (uploaded_by_artist_id);

CREATE TRIGGER trg_order_deliverables_updated_at
  BEFORE UPDATE ON order_deliverables
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

-- Defense-in-depth view: guarantees final_asset_key is NULL until final_paid = TRUE
CREATE VIEW v_client_order_deliverables AS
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
  d.updated_at
FROM order_deliverables d
JOIN commission_orders o ON o.id = d.order_id;

-- ----------------------------------------------------------------------------
-- 7. disputes (Order-scoped dispute tracking & resolution)
-- ----------------------------------------------------------------------------
CREATE TABLE disputes (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id            UUID        NOT NULL,
  opened_by_user_id   UUID        NOT NULL,
  reason_code         VARCHAR(40) NOT NULL,
  details             TEXT        NOT NULL,
  resolution_status   VARCHAR(32) NOT NULL DEFAULT 'OPEN',
  resolution_notes    TEXT,
  resolved_by_admin_id UUID,
  resolved_at         TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  search_vector       TSVECTOR GENERATED ALWAYS AS (
    to_tsvector('english', COALESCE(details, '') || ' ' || COALESCE(resolution_notes, ''))
  ) STORED,

  CONSTRAINT fk_disputes_order
    FOREIGN KEY (order_id) REFERENCES commission_orders (id) ON DELETE RESTRICT,
  CONSTRAINT fk_disputes_opened_by
    FOREIGN KEY (opened_by_user_id) REFERENCES users (id) ON DELETE RESTRICT,
  CONSTRAINT fk_disputes_resolved_by
    FOREIGN KEY (resolved_by_admin_id) REFERENCES users (id) ON DELETE RESTRICT,
  CONSTRAINT chk_disputes_reason_code CHECK (
    reason_code IN (
      'MISSED_UPDATE_DEADLINE',
      'MISSED_COMPLETION_DEADLINE',
      'QUALITY_MISMATCH',
      'UNRESPONSIVE_PARTY',
      'SCOPE_CREEP',
      'UNAUTHORIZED_USE',
      'PAYMENT_ISSUE',
      'OTHER'
    )
  ),
  CONSTRAINT chk_disputes_details_length CHECK (
    char_length(TRIM(details)) BETWEEN 10 AND 5000
  ),
  CONSTRAINT chk_disputes_resolution_status CHECK (
    resolution_status IN (
      'OPEN',
      'UNDER_REVIEW',
      'RESOLVED_REFUND',
      'RESOLVED_PARTIAL_REFUND',
      'RESOLVED_RELEASE_TO_ARTIST',
      'DISMISSED'
    )
  ),
  CONSTRAINT chk_disputes_resolution_notes_length CHECK (
    resolution_notes IS NULL OR char_length(resolution_notes) <= 5000
  ),
  CONSTRAINT chk_disputes_open_has_no_resolution_meta CHECK (
    resolution_status NOT IN ('OPEN', 'UNDER_REVIEW')
    OR (resolved_at IS NULL AND resolved_by_admin_id IS NULL)
  )
);

-- At most one active dispute per order at a time
CREATE UNIQUE INDEX uq_disputes_one_active_per_order
  ON disputes (order_id)
  WHERE resolution_status IN ('OPEN', 'UNDER_REVIEW');

CREATE INDEX idx_disputes_order_created
  ON disputes (order_id, created_at DESC);
CREATE INDEX idx_disputes_opened_by
  ON disputes (opened_by_user_id);
CREATE INDEX idx_disputes_active_status
  ON disputes (resolution_status, created_at ASC)
  WHERE resolution_status IN ('OPEN', 'UNDER_REVIEW');
CREATE INDEX idx_disputes_search_gin
  ON disputes USING GIN (search_vector);

CREATE TRIGGER trg_disputes_updated_at
  BEFORE UPDATE ON disputes
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

COMMIT;
