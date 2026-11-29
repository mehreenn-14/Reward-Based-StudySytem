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

const STATUS_BADGE_CLASS: Record<TaskStatus, string> = {
  Pending: 'status-badge status-badge--pending',
  Overdue: 'status-badge status-badge--overdue',
  Completed: 'status-badge status-badge--completed',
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

  return (
    <li className={`item-row task-row${task.isCompleted ? ' task-row--completed' : ''}${task.status === 'Overdue' ? ' task-row--overdue' : ''}`}>
      <div className="task-row__head">
        <strong className="task-row__title">{task.title}</strong>
        <span className={STATUS_BADGE_CLASS[task.status]}>{task.status}</span>
      </div>
      <div className="task-row__meta">
        <span>
          Date: <strong>{task.targetDate}</strong>
        </span>
        <span aria-hidden="true">·</span>
        <span>
          Priority: <strong>{task.priority}</strong>
        </span>
      </div>
      {!task.isCompleted && (
        <div className="task-row__controls">
          <button
            type="button"
            disabled={saving}
            className={`btn btn--soft btn--sm btn-complete-check${saving ? ' btn--loading' : ''}`}
            onClick={() => void handleComplete()}
          >
            {saving ? 'Working...' : 'Complete'}
          </button>

          {task.status === 'Pending' && (
            <div className="task-row__edit-group">
              <label className="field field--inline">
                Priority:
                <select
                  value={priority}
                  onChange={(e) => setPriority(e.target.value as TaskPriority)}
                  disabled={saving}
                  className="select"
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
                className="btn btn--secondary btn--sm"
                onClick={() => void handlePrioritySave()}
              >
                Save priority
              </button>
            </div>
          )}

          <div className="task-row__edit-group">
            <label className="field field--inline">
              Target date:
              <input
                type="date"
                value={targetDate}
                onChange={(e) => setTargetDate(e.target.value)}
                disabled={saving}
                className="input"
              />
            </label>
            <button
              type="button"
              disabled={saving || targetDate === task.targetDate || !targetDate}
              className="btn btn--secondary btn--sm"
              onClick={() => void handleDateSave()}
            >
              Save date
            </button>
          </div>
        </div>
      )}
    </li>
  );
}

export function TasksPage({
  userTimezone,
  onTaskCompleted,
  embedded = false,
}: {
  userTimezone: string;
  onTaskCompleted?: () => Promise<void> | void;
  embedded?: boolean;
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

  const completedCount = tasks.filter((task) => task.isCompleted).length;
  const overdueCount = tasks.filter((task) => task.status === 'Overdue').length;
  const openCount = tasks.length - completedCount;

  return (
    <section className={`tasks-page${embedded ? ' tasks-embedded' : ' glass-panel page-panel'}`}>
      {!embedded && (
        <div className="page-panel__header">
          <h2>Tasks</h2>
        </div>
      )}

      {error && (
        <p role="alert" className="feedback feedback--error">
          {error}
        </p>
      )}

      {!loading && (
        <div className="task-overview" aria-label="Task overview">
          <div className="task-overview__item">
            <span className="task-overview__value">{openCount}</span>
            <span className="task-overview__label">To do</span>
          </div>
          <div className="task-overview__item task-overview__item--overdue">
            <span className="task-overview__value">{overdueCount}</span>
            <span className="task-overview__label">Overdue</span>
          </div>
          <div className="task-overview__item task-overview__item--done">
            <span className="task-overview__value">{completedCount}</span>
            <span className="task-overview__label">Completed</span>
          </div>
        </div>
      )}

      <form className="create-form" onSubmit={(e) => void handleCreate(e)}>
        <div className="task-create__heading">
          <span className="task-create__seal" aria-hidden="true">+</span>
          <div>
            <h3>Add to your study slate</h3>
            <p>Give your next step a date and priority.</p>
          </div>
        </div>
        <label className="field">
          Title (1–100 characters)
          <input
            type="text"
            required
            maxLength={100}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            className="input"
          />
        </label>
        <div className="create-form__grid">
          <label className="field">
            Target date
            <input
              type="date"
              required
              value={targetDate}
              onChange={(e) => setTargetDate(e.target.value)}
              className="input"
            />
          </label>
          <label className="field">
            Priority
            <select
              value={priority}
              onChange={(e) => setPriority(e.target.value as TaskPriority)}
              className="select"
            >
              {PRIORITIES.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          </label>
        </div>
        <button
          type="submit"
          disabled={submitting}
          className={`btn btn--primary${submitting ? ' btn--loading' : ''}`}
        >
          {submitting ? 'Adding...' : 'Add Task'}
        </button>
      </form>

      {loading ? (
        <p className="state-box">Loading tasks...</p>
      ) : tasks.length === 0 ? (
        <p className="state-box">No tasks yet.</p>
      ) : (
        <ul className="item-list">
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
