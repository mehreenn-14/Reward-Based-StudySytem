-- S10 migration: long_term_goals table owned by RewardService
-- Sources: FR-014, AC-017, Glossary 4, ADR-001
-- Note: 500-character upper bound is a technical abuse-prevention safeguard (not in PRD).

CREATE TABLE long_term_goals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES user_profiles(id),
  text TEXT NOT NULL CHECK (char_length(btrim(text)) BETWEEN 1 AND 500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX long_term_goals_user_created_idx
  ON long_term_goals (user_id, created_at DESC, id DESC);
