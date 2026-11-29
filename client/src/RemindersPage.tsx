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
    <li className={`item-row reminder-row reminder-row--${reminder.kind.toLowerCase()}`}>
      <div className="reminder-row__head">
        <span className="reminder-row__seal" aria-hidden="true">
          {reminder.kind === 'DAILY' ? '☼' : '日'}
        </span>
        <div className="reminder-row__identity">
          <p className="reminder-row__message">{reminder.message}</p>
          <span className="reminder-row__type">
            {reminder.kind === 'DAILY' ? 'Daily ritual' : 'One-time reminder'}
          </span>
        </div>
        <span className={`reminder-row__status${reminder.active ? '' : ' reminder-row__status--done'}`}>
          {reminder.active ? 'Scheduled' : 'Completed'}
        </span>
      </div>
      <p className="reminder-row__meta">{scheduleSummary}</p>
      <p className="reminder-row__next">
        {reminder.nextDueAt
          ? `Next email: ${formatDueInTimezone(reminder.nextDueAt, reminder.timezone)}`
          : reminder.active
            ? 'Pending scheduling'
            : 'Completed'}
      </p>
      <div className="row-actions">
        {confirmingDelete ? (
          <>
            <span className="row-confirm-text">Delete this reminder?</span>
            <button
              type="button"
              disabled={busy}
              className={`btn btn--danger btn--sm${busy ? ' btn--loading' : ''}`}
              onClick={() => void handleConfirmDelete()}
            >
              {busy ? 'Deleting...' : 'Confirm delete'}
            </button>
            <button
              type="button"
              disabled={busy}
              className="btn btn--soft btn--sm"
              onClick={() => setConfirmingDelete(false)}
            >
              Cancel
            </button>
          </>
        ) : (
          <button
            type="button"
            disabled={busy}
            className="btn btn--danger btn--sm"
            onClick={() => setConfirmingDelete(true)}
          >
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

  const dailyCount = reminders.filter((reminder) => reminder.kind === 'DAILY').length;
  const oneOffCount = reminders.length - dailyCount;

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
    <section className="glass-panel page-panel reminders-page">
      <div className="page-panel__header">
        <h2>Email Reminders</h2>
        <span className="reminder-timezone-chip">
          <span aria-hidden="true">◷</span> {userTimezone}
        </span>
      </div>
      <p className="page-panel__intro">
        Sent to <strong>{userEmail ?? 'your registered email'}</strong> using your local timezone (
        <strong>{userTimezone}</strong>). Up to {REMINDER_MAX_SCHEDULES} schedules.
      </p>
      {error && (
        <p role="alert" className="feedback feedback--error">
          {error}
        </p>
      )}

      {!loading && (
        <div className="reminder-overview" aria-label="Reminder overview">
          <div className="reminder-overview__item">
            <span className="reminder-overview__icon" aria-hidden="true">☼</span>
            <span className="reminder-overview__value">{dailyCount}</span>
            <span className="reminder-overview__label">Daily</span>
          </div>
          <div className="reminder-overview__item">
            <span className="reminder-overview__icon" aria-hidden="true">日</span>
            <span className="reminder-overview__value">{oneOffCount}</span>
            <span className="reminder-overview__label">One-off</span>
          </div>
          <div className="reminder-overview__item reminder-overview__item--remaining">
            <span className="reminder-overview__value">
              {Math.max(0, REMINDER_MAX_SCHEDULES - reminders.length)}
            </span>
            <span className="reminder-overview__label">Schedules available</span>
          </div>
        </div>
      )}

      <form className="create-form reminder-compose" onSubmit={(e) => void handleCreate(e)}>
        <div className="reminder-compose__heading">
          <span className="reminder-compose__seal" aria-hidden="true">鈴</span>
          <div>
            <h3>Set a gentle nudge</h3>
            <p>Choose when to be reminded and what you want to remember.</p>
          </div>
        </div>
        <div className="create-form__grid">
          <label className="field">
            Schedule type
            <select
              value={kind}
              onChange={(e) => setKind(e.target.value as ReminderKind)}
              className="select"
            >
              <option value="DAILY">Daily</option>
              <option value="ONE_OFF">One-off</option>
            </select>
          </label>

          {kind === 'ONE_OFF' && (
            <label className="field">
              Date
              <input
                type="date"
                required
                value={localDate}
                onChange={(e) => setLocalDate(e.target.value)}
                className="input"
              />
            </label>
          )}

          <label className="field">
            Time (local)
            <input
              type="time"
              required
              value={localTime}
              onChange={(e) => setLocalTime(e.target.value)}
              className="input"
            />
          </label>
        </div>

        <label className="field">
          Message (1–{REMINDER_MESSAGE_MAX_LENGTH} characters)
          <input
            type="text"
            required
            maxLength={REMINDER_MESSAGE_MAX_LENGTH}
            placeholder="e.g., Review lecture notes"
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            className="input"
          />
        </label>

        <button
          type="submit"
          disabled={submitting}
          className={`btn btn--primary${submitting ? ' btn--loading' : ''}`}
        >
          {submitting ? 'Saving...' : 'Add Reminder'}
        </button>
      </form>

      {loading ? (
        <p className="state-box">Loading reminders...</p>
      ) : reminders.length === 0 ? (
        <p className="state-box">No reminder schedules yet.</p>
      ) : (
        <ul className="item-list">
          {reminders.map((reminder) => (
            <ReminderRow key={reminder.id} reminder={reminder} onDelete={handleDelete} />
          ))}
        </ul>
      )}
    </section>
  );
}
