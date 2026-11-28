import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  ApiError,
  completeTask,
  createTask,
  fetchTasks,
  updateTaskPriority,
  updateTaskTargetDate,
  type TaskData,
  type TaskPriority,
  type TaskStatus,
} from './api';

const PRIORITIES: readonly TaskPriority[] = ['HIGH', 'MEDIUM', 'LOW'];

const STATUS_BADGE_STYLES: Record<TaskStatus, { background: string; color: string }> = {
  Pending: { background: '#dbeafe', color: '#1d4ed8' },
  Overdue: { background: '#fee2e2', color: '#b91c1c' },
  Completed: { background: '#dcfce7', color: '#15803d' },
};

function getTodayInTimezone(timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date());
    const year = parts.find((p) => p.type === 'year')?.value;
    const month = parts.find((p) => p.type === 'month')?.value;
    const day = parts.find((p) => p.type === 'day')?.value;
    if (year && month && day) {
      return `${year}-${month}-${day}`;
    }
  } catch {
    // Fallback below
  }
  return new Date().toISOString().slice(0, 10);
}

function errorMessageOf(err: unknown): string {
  if (err instanceof ApiError) {
    return err.message;
  }
  if (err instanceof Error) {
    return err.message;
  }
  return 'Something went wrong';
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

function TaskRow({
  task,
  onSavePriority,
  onSaveTargetDate,
  onComplete,
}: {
  task: TaskData;
  onSavePriority: (taskId: string, priority: TaskPriority) => Promise<void>;
  onSaveTargetDate: (taskId: string, targetDate: string) => Promise<void>;
  onComplete: (taskId: string) => Promise<void>;
}) {
  const [priority, setPriority] = useState<TaskPriority>(task.priority);
  const [targetDate, setTargetDate] = useState(task.targetDate);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setPriority(task.priority);
  }, [task.priority]);

  useEffect(() => {
    setTargetDate(task.targetDate);
  }, [task.targetDate]);

  async function handlePrioritySave() {
    setSaving(true);
    try {
      await onSavePriority(task.id, priority);
    } finally {
      setSaving(false);
    }
  }

  async function handleDateSave() {
    setSaving(true);
    try {
      await onSaveTargetDate(task.id, targetDate);
    } finally {
      setSaving(false);
    }
  }

  async function handleComplete() {
    setSaving(true);
    try {
      await onComplete(task.id);
    } finally {
      setSaving(false);
    }
  }

  const badgeColors = STATUS_BADGE_STYLES[task.status];

  return (
    <li
      style={{
        border: '1px solid #d1d5db',
        padding: '0.75rem',
        marginBottom: '0.75rem',
        listStyle: 'none',
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
        <strong>{task.title}</strong>
        <span
          style={{
            fontSize: '0.8rem',
            fontWeight: 600,
            padding: '0.15rem 0.5rem',
            borderRadius: '9999px',
            backgroundColor: badgeColors.background,
            color: badgeColors.color,
          }}
        >
          {task.status}
        </span>
      </div>
      <div style={{ fontSize: '0.9rem', margin: '0.25rem 0 0.5rem' }}>
        Date: <strong>{task.targetDate}</strong> | Priority: <strong>{task.priority}</strong>
      </div>
      {!task.isCompleted && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', alignItems: 'center' }}>
          <button
            type="button"
            disabled={saving}
            onClick={() => void handleComplete()}
          >
            {saving ? 'Working...' : 'Complete'}
          </button>

          {task.status === 'Pending' && (
            <>
              <label>
                Priority:{' '}
                <select
                  value={priority}
                  onChange={(e) => setPriority(e.target.value as TaskPriority)}
                  disabled={saving}
                >
                  {PRIORITIES.map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                disabled={saving || priority === task.priority}
                onClick={() => void handlePrioritySave()}
              >
                Save priority
              </button>
            </>
          )}

          <label>
            Target date:{' '}
            <input
              type="date"
              value={targetDate}
              onChange={(e) => setTargetDate(e.target.value)}
              disabled={saving}
            />
          </label>
          <button
            type="button"
            disabled={saving || targetDate === task.targetDate || !targetDate}
            onClick={() => void handleDateSave()}
          >
            Save date
          </button>
        </div>
      )}
    </li>
  );
}

export function TasksPage({
  userTimezone,
  onTaskCompleted,
}: {
  userTimezone: string;
  onTaskCompleted?: () => Promise<void> | void;
}) {
  const [tasks, setTasks] = useState<TaskData[]>([]);
  const [loading, setLoading] = useState(true);
  const [title, setTitle] = useState('');
  const [targetDate, setTargetDate] = useState(() => getTodayInTimezone(userTimezone));
  const [priority, setPriority] = useState<TaskPriority>('MEDIUM');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadTasks = useCallback(async () => {
    setLoading(true);
    try {
      const list = await fetchTasks();
      setTasks(list);
    } catch (err) {
      setError(errorMessageOf(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadTasks();
  }, [loadTasks, userTimezone]);

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await createTask({ title, targetDate, priority });
      setTitle('');
      await loadTasks();
    } catch (err) {
      setError(errorMessageOf(err));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSavePriority(taskId: string, nextPriority: TaskPriority) {
    setError(null);
    try {
      await updateTaskPriority(taskId, nextPriority);
      await loadTasks();
    } catch (err) {
      setError(errorMessageOf(err));
    }
  }

  async function handleSaveTargetDate(taskId: string, nextDate: string) {
    setError(null);
    try {
      await updateTaskTargetDate(taskId, nextDate);
      await loadTasks();
    } catch (err) {
      setError(errorMessageOf(err));
    }
  }

  async function handleComplete(taskId: string) {
    setError(null);
    try {
      await completeTask(taskId);
      await Promise.all([loadTasks(), Promise.resolve(onTaskCompleted?.())]);
    } catch (err) {
      setError(errorMessageOf(err));
    }
  }

  return (
    <section>
      <h2>Tasks</h2>
      {error && <p style={{ color: '#b91c1c' }}>{error}</p>}

      <form onSubmit={(e) => void handleCreate(e)} style={{ marginBottom: '1.5rem' }}>
        <label style={fieldStyle}>
          Title (1–100 characters)
          <input
            type="text"
            required
            maxLength={100}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            style={inputStyle}
          />
        </label>
        <label style={fieldStyle}>
          Target date
          <input
            type="date"
            required
            value={targetDate}
            onChange={(e) => setTargetDate(e.target.value)}
            style={inputStyle}
          />
        </label>
        <label style={fieldStyle}>
          Priority
          <select
            value={priority}
            onChange={(e) => setPriority(e.target.value as TaskPriority)}
            style={inputStyle}
          >
            {PRIORITIES.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
        </label>
        <button type="submit" disabled={submitting}>
          {submitting ? 'Adding...' : 'Add Task'}
        </button>
      </form>

      {loading ? (
        <p>Loading tasks...</p>
      ) : tasks.length === 0 ? (
        <p>No tasks yet.</p>
      ) : (
        <ul style={{ padding: 0 }}>
          {tasks.map((task) => (
            <TaskRow
              key={task.id}
              task={task}
              onSavePriority={handleSavePriority}
              onSaveTargetDate={handleSaveTargetDate}
              onComplete={handleComplete}
            />
          ))}
        </ul>
      )}
    </section>
  );
}
