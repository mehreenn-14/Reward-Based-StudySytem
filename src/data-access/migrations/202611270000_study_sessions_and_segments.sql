-- S5 migration: study_sessions and study_segments owned by StudyService
-- Sources: FR-004, NFR-003, BR-005, BR-019, ADR-001, ADR-003 (Gap A: timezone column)

CREATE TABLE study_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES user_profiles(id),
  state TEXT NOT NULL CHECK (state IN ('ACTIVE', 'PAUSED', 'STOPPED', 'INTERRUPTED')),
  timezone TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL,
  last_heartbeat_at TIMESTAMPTZ NOT NULL,
  confirmed_until TIMESTAMPTZ,
  stopped_at TIMESTAMPTZ
);

-- BR-019, AC-022: at most one ACTIVE or PAUSED study session per Student
CREATE UNIQUE INDEX study_sessions_one_open_per_user_idx
  ON study_sessions (user_id)
  WHERE state IN ('ACTIVE', 'PAUSED');

CREATE TABLE study_segments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL REFERENCES study_sessions(id),
  user_id UUID NOT NULL REFERENCES user_profiles(id),
  local_date DATE NOT NULL,
  started_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ,
  minutes INTEGER CHECK (minutes >= 0)
);

-- At most one open segment per study session while ACTIVE
CREATE UNIQUE INDEX study_segments_one_open_per_session_idx
  ON study_segments (session_id)
  WHERE ended_at IS NULL;

-- Supports daily Study Hours (S6) and streak sums (S7) by local_date
CREATE INDEX study_segments_user_local_date_idx
  ON study_segments (user_id, local_date);
