-- S2 migration: tasks table owned by TaskService
-- Sources: FR-002, FR-003, BR-002, BR-003, BR-006, BR-014, BR-022, ADR-001, ADR-003

CREATE TABLE tasks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES user_profiles(id),
  title TEXT NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 100),
  priority TEXT NOT NULL CHECK (priority IN ('HIGH', 'MEDIUM', 'LOW')),
  target_date DATE NOT NULL,
  is_completed BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ADR-003 (ASR 6: Option B): partial index supporting open-task queries
CREATE INDEX tasks_user_target_date_open_idx
  ON tasks (user_id, target_date)
  WHERE is_completed = false;
