-- S1 migration: track last timezone change for 24-hour cooldown (ADR-003)
ALTER TABLE user_profiles
  ADD COLUMN timezone_changed_at TIMESTAMPTZ;
