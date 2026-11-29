-- S7: streak_settings table (FR-005, BR-021, ADR-003)
-- Keeps a history row each time a Student changes their daily study minimum.
-- The current streak is computed on read from study_segments and this history;
-- no counter is stored and no Coins/Points are awarded (BR-021).
-- TODO(S15): account deletion must remove the Student's streak_settings rows.

CREATE TABLE streak_settings (
  user_id        UUID    NOT NULL REFERENCES user_profiles(id),
  min_minutes    INTEGER NOT NULL CHECK (min_minutes BETWEEN 1 AND 1440),
  effective_from DATE    NOT NULL,
  PRIMARY KEY (user_id, effective_from)
);
