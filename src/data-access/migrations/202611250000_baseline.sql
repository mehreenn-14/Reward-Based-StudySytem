-- Baseline migration (S0): user_profiles, wallets, economy_transactions
-- Sources: ADR-001, ADR-002, ADR-003, ADR-004, ADR-005

CREATE TABLE user_profiles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  auth_subject TEXT UNIQUE,
  email TEXT,
  display_name TEXT,
  user_timezone TEXT NOT NULL DEFAULT 'UTC',
  deleted_at TIMESTAMPTZ
);

-- ADR-005: case-insensitive unique display name once set (BR-017)
CREATE UNIQUE INDEX user_profiles_display_name_uq
  ON user_profiles (lower(display_name))
  WHERE display_name IS NOT NULL;

CREATE TABLE wallets (
  user_id UUID PRIMARY KEY REFERENCES user_profiles(id),
  points_balance INTEGER NOT NULL DEFAULT 0 CHECK (points_balance >= 0),
  reserved_points INTEGER NOT NULL DEFAULT 0 CHECK (reserved_points >= 0),
  coins_balance INTEGER NOT NULL DEFAULT 0 CHECK (coins_balance >= 0),
  total_points INTEGER GENERATED ALWAYS AS (points_balance + reserved_points) STORED,
  last_reset_month DATE NOT NULL
);

-- ADR-004: supports dynamic leaderboard ranking by total_points
CREATE INDEX wallets_rank_idx ON wallets (total_points DESC, user_id);

CREATE TABLE economy_transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES wallets(user_id),
  kind TEXT NOT NULL CHECK (
    kind IN (
      'AWARD',
      'REDEEM',
      'ESCROW_HOLD',
      'ESCROW_PAYOUT',
      'ESCROW_REFUND',
      'MONTHLY_RESET'
    )
  ),
  points_delta INTEGER NOT NULL DEFAULT 0,
  reserved_delta INTEGER NOT NULL DEFAULT 0,
  coins_delta INTEGER NOT NULL DEFAULT 0,
  award_key TEXT UNIQUE,
  ref_type TEXT,
  ref_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
