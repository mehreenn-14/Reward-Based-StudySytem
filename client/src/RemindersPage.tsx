import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  ApiError,
  createReminder,
  deleteReminder,
  fetchReminders,
  type ReminderKind,
  type ReminderScheduleData,
} from './api';

const REMINDER_MESSAGE_MAX_LENGTH = 100;
const REMINDER_MAX_SCHEDULES = 10;

function errorMessageOf(err: unknown): string {
  if (err instanceof ApiError) {
    return err.message;
  }
  if (err instanceof Error) {
    return err.message;
  }
  return 'Something went wrong';
}

function formatDueInTimezone(iso: string, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat(undefined, {
      timeZone,
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

const fieldStyle = {
  display: 'block',
  marginBottom: '0.75rem',
} as const;

const inputStyle = {
  display: 'block',
  width: '100%',
  padding: '0.4rem',
  marginTop: '0.25rem',
  boxSizing: 'border-box',
} as const;

function ReminderRow({
  reminder,
  onDelete,
}: {
  reminder: ReminderScheduleData;
  onDelete: (id: string) => Promise<void>;
}) {
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [busy, setBusy] = useState(false);

  async function handleConfirmDelete() {
    setBusy(true);
    try {
      await onDelete(reminder.id);
    } finally {
      setBusy(false);
      setConfirmingDelete(false);
    }
  }

  const scheduleSummary =
    reminder.kind === 'ONE_OFF'
      ? `One-off on ${reminder.localDate ?? ''} at ${reminder.localTime} (${reminder.timezone})`
      : `Daily at ${reminder.localTime} (${reminder.timezone})`;

  return (
    <li
      style={{
        border: '1px solid #d1d5db',
        padding: '0.75rem',
        marginBottom: '0.75rem',
        listStyle: 'none',
      }}
    >
      <p style={{ margin: '0 0 0.25rem 0', fontWeight: 600, overflowWrap: 'anywhere' }}>
        {reminder.message}
      </p>
      <p style={{ margin: '0 0 0.25rem 0', fontSize: '0.9rem', color: '#374151' }}>
        {scheduleSummary}
      </p>
      <p style={{ margin: '0 0 0.5rem 0', fontSize: '0.85rem', color: '#4b5563' }}>
        {reminder.nextDueAt
          ? `Next email: ${formatDueInTimezone(reminder.nextDueAt, reminder.timezone)}`
          : reminder.active
            ? 'Pending scheduling'
            : 'Completed'}
      </p>
      <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
        {confirmingDelete ? (
          <>
            <span>Delete this reminder?</span>
            <button type="button" disabled={busy} onClick={() => void handleConfirmDelete()}>
              {busy ? 'Deleting...' : 'Confirm delete'}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => setConfirmingDelete(false)}
            >
              Cancel
            </button>
          </>
        ) : (
          <button type="button" disabled={busy} onClick={() => setConfirmingDelete(true)}>
            Delete
          </button>
        )}
      </div>
    </li>
  );
}

export function RemindersPage({
  userTimezone,
  userEmail,
}: {
  userTimezone: string;
  userEmail: string | null;
}) {
  const [reminders, setReminders] = useState<ReminderScheduleData[]>([]);
  const [loading, setLoading] = useState(true);
  const [kind, setKind] = useState<ReminderKind>('DAILY');
  const [localDate, setLocalDate] = useState('');
  const [localTime, setLocalTime] = useState('09:00');
  const [message, setMessage] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadReminders = useCallback(async () => {
    setLoading(true);
    try {
      const list = await fetchReminders();
      setReminders(list);
    } catch (err) {
      setError(errorMessageOf(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadReminders();
  }, [loadReminders]);

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (message.trim().length === 0) {
      setError(`Message must be between 1 and ${REMINDER_MESSAGE_MAX_LENGTH} characters`);
      return;
    }

    setSubmitting(true);
    try {
      await createReminder({
        kind,
        localDate: kind === 'ONE_OFF' ? localDate : undefined,
        localTime,
        message,
      });
      setMessage('');
      if (kind === 'ONE_OFF') {
        setLocalDate('');
      }
      await loadReminders();
    } catch (err) {
      setError(errorMessageOf(err));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleDelete(scheduleId: string) {
    setError(null);
    try {
      await deleteReminder(scheduleId);
      await loadReminders();
    } catch (err) {
      setError(errorMessageOf(err));
    }
  }

  return (
    <section>
      <h2>Email Reminders</h2>
      <p style={{ fontSize: '0.9rem', color: '#4b5563', marginTop: 0 }}>
        Sent to <strong>{userEmail ?? 'your registered email'}</strong> using your local timezone (
        <strong>{userTimezone}</strong>). Up to {REMINDER_MAX_SCHEDULES} schedules.
      </p>
      {error && <p style={{ color: '#b91c1c' }}>{error}</p>}

      <form onSubmit={(e) => void handleCreate(e)} style={{ marginBottom: '1.5rem' }}>
        <label style={fieldStyle}>
          Schedule type
          <select
            value={kind}
            onChange={(e) => setKind(e.target.value as ReminderKind)}
            style={inputStyle}
          >
            <option value="DAILY">Daily</option>
            <option value="ONE_OFF">One-off</option>
          </select>
        </label>

        {kind === 'ONE_OFF' && (
          <label style={fieldStyle}>
            Date
            <input
              type="date"
              required
              value={localDate}
              onChange={(e) => setLocalDate(e.target.value)}
              style={inputStyle}
            />
          </label>
        )}

        <label style={fieldStyle}>
          Time (local)
          <input
            type="time"
            required
            value={localTime}
            onChange={(e) => setLocalTime(e.target.value)}
            style={inputStyle}
          />
        </label>

        <label style={fieldStyle}>
          Message (1–{REMINDER_MESSAGE_MAX_LENGTH} characters)
          <input
            type="text"
            required
            maxLength={REMINDER_MESSAGE_MAX_LENGTH}
            placeholder="e.g., Review lecture notes"
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            style={inputStyle}
          />
        </label>

        <button type="submit" disabled={submitting}>
          {submitting ? 'Saving...' : 'Add Reminder'}
        </button>
      </form>

      {loading ? (
        <p>Loading reminders...</p>
      ) : reminders.length === 0 ? (
        <p>No reminder schedules yet.</p>
      ) : (
        <ul style={{ padding: 0 }}>
          {reminders.map((reminder) => (
            <ReminderRow key={reminder.id} reminder={reminder} onDelete={handleDelete} />
          ))}
        </ul>
      )}
    </section>
  );
}
