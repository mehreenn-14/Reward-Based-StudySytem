-- S8 migration: rewards table owned by RewardService
-- Sources: FR-013, BR-016, AC-016, ADR-001

CREATE TABLE rewards (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES user_profiles(id),
  title TEXT NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 100),
  cost INTEGER NOT NULL CHECK (cost >= 10),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX rewards_user_created_idx
  ON rewards (user_id, created_at DESC, id DESC);
