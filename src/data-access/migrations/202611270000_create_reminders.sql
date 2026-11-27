-- S13 migration: reminder_schedules, scheduled_reminders, system_alerts owned by ReminderService
-- Sources: FR-011, BR-020, AC-011, AC-021, ADR-001, ADR-005
-- Note: recipient_email (Option A via RequestContext) and created_at are additional columns beyond ADR-005.

CREATE TABLE reminder_schedules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES user_profiles(id),
  kind TEXT NOT NULL CHECK (kind IN ('ONE_OFF', 'DAILY')),
  local_date DATE,
  local_time TIME NOT NULL,
  timezone TEXT NOT NULL CHECK (char_length(btrim(timezone)) > 0),
  recipient_email TEXT NOT NULL CHECK (char_length(btrim(recipient_email)) > 0),
  message TEXT NOT NULL CHECK (char_length(btrim(message)) BETWEEN 1 AND 100),
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (
    (kind = 'ONE_OFF' AND local_date IS NOT NULL) OR
    (kind = 'DAILY' AND local_date IS NULL)
  )
);

CREATE INDEX reminder_schedules_user_idx
  ON reminder_schedules (user_id, created_at DESC, id DESC);

CREATE INDEX reminder_schedules_active_daily_idx
  ON reminder_schedules (id)
  WHERE active = true AND kind = 'DAILY';

CREATE TABLE scheduled_reminders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES user_profiles(id),
  schedule_id UUID NOT NULL REFERENCES reminder_schedules(id) ON DELETE CASCADE,
  due_at TIMESTAMPTZ NOT NULL,
  state TEXT NOT NULL CHECK (
    state IN ('SCHEDULED', 'SENDING', 'SENT', 'EXPIRED', 'FAILED_PERMANENT')
  ),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at TIMESTAMPTZ NOT NULL,
  lease_expires_at TIMESTAMPTZ,
  last_error TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  student_notified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX scheduled_reminders_due_idx
  ON scheduled_reminders (next_attempt_at, id)
  WHERE state = 'SCHEDULED';

CREATE INDEX scheduled_reminders_lease_idx
  ON scheduled_reminders (lease_expires_at)
  WHERE state = 'SENDING';

CREATE INDEX scheduled_reminders_notice_idx
  ON scheduled_reminders (user_id, due_at DESC)
  WHERE state = 'FAILED_PERMANENT' AND student_notified_at IS NULL;

CREATE INDEX scheduled_reminders_schedule_state_idx
  ON scheduled_reminders (schedule_id, state);

CREATE TABLE system_alerts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind TEXT NOT NULL CHECK (char_length(btrim(kind)) > 0),
  detail TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX system_alerts_created_idx
  ON system_alerts (created_at DESC, id DESC);
