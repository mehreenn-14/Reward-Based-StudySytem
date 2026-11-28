-- S6: study_payments table (BR-015, ADR-002, ADR-003)
-- Tracks cumulative coins/points paid per user, session, and local Day.
-- Used by StudyService to compute the differential at each pause or stop,
-- ensuring each Day's total is floor(minutes/3) Coins and floor(minutes/6) Points
-- and each payment is exactly the incremental difference (never double-paid).

CREATE TABLE study_payments (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id  UUID        NOT NULL REFERENCES study_sessions(id),
  user_id     UUID        NOT NULL REFERENCES user_profiles(id),
  local_date  DATE        NOT NULL,
  -- event_no is monotonically increasing per session; shared across Days of one pause/stop event.
  -- Combined with local_date it forms the economy award key: study:{userId}:{sessionId}:{eventNo}:{localDate}
  event_no    INT         NOT NULL,
  coins_paid  INT         NOT NULL CHECK (coins_paid >= 0),
  points_paid INT         NOT NULL CHECK (points_paid >= 0),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Idempotency guard: one row per session per event per Day (ADR-002)
  UNIQUE (session_id, event_no, local_date)
);

-- Speed up "what has already been paid for this user/Day?" lookups (BR-015)
CREATE INDEX study_payments_user_local_date_idx
  ON study_payments (user_id, local_date);
