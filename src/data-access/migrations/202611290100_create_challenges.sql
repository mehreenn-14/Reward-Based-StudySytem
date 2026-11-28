-- S14a: challenges table (FR-010, BR-007 to BR-010, BR-018, AC-010, AC-020, ADR-001, ADR-002)
-- Owned exclusively by ChallengeService.
-- created_at and accepted_at are supplied from the injected Clock (no DB clock defaults).

CREATE TABLE challenges (
  id           UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  sender_id    UUID        NOT NULL REFERENCES user_profiles(id),
  recipient_id UUID        NOT NULL REFERENCES user_profiles(id),
  wager        INTEGER     NOT NULL CHECK (wager >= 1),
  deadline     TIMESTAMPTZ NOT NULL,
  state        TEXT        NOT NULL CHECK (state IN (
                             'PENDING', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'CANCELLED', 'RESOLVED'
                           )),
  accepted_at  TIMESTAMPTZ,
  winner_id    UUID        REFERENCES user_profiles(id), -- written only by S14b
  created_at   TIMESTAMPTZ NOT NULL,
  low_id       UUID        GENERATED ALWAYS AS (LEAST(sender_id, recipient_id)) STORED,
  high_id      UUID        GENERATED ALWAYS AS (GREATEST(sender_id, recipient_id)) STORED,
  CHECK (sender_id <> recipient_id)
);

-- BR-018, AC-020: at most one open challenge (PENDING or ACCEPTED) between the same two Students
CREATE UNIQUE INDEX challenges_one_open_per_pair_idx
  ON challenges (low_id, high_id)
  WHERE state IN ('PENDING', 'ACCEPTED');

CREATE INDEX challenges_sender_idx ON challenges (sender_id);
CREATE INDEX challenges_recipient_idx ON challenges (recipient_id);
