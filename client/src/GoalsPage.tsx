import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  ApiError,
  createGoal,
  deleteGoal,
  fetchGoals,
  updateGoal,
  type GoalData,
} from './api';

const GOAL_TEXT_MAX_LENGTH = 500;

function errorMessageOf(err: unknown): string {
  if (err instanceof ApiError) {
    return err.message;
  }
  if (err instanceof Error) {
    return err.message;
  }
  return 'Something went wrong';
}

function GoalRow({
  goal,
  onSave,
  onDelete,
}: {
  goal: GoalData;
  onSave: (goalId: string, text: string) => Promise<void>;
  onDelete: (goalId: string) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [text, setText] = useState(goal.text);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setText(goal.text);
  }, [goal.text]);

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      await onSave(goal.id, text);
      setEditing(false);
    } finally {
      setBusy(false);
    }
  }

  async function handleConfirmDelete() {
    setBusy(true);
    try {
      await onDelete(goal.id);
    } finally {
      setBusy(false);
      setConfirmingDelete(false);
    }
  }

  function handleCancelEdit() {
    setText(goal.text);
    setEditing(false);
  }

  return (
    <li className="item-row">
      {editing ? (
        <form className="inline-edit-form" onSubmit={(e) => void handleSave(e)}>
          <label className="field">
            Goal (1–{GOAL_TEXT_MAX_LENGTH} characters)
            <textarea
              required
              rows={3}
              maxLength={GOAL_TEXT_MAX_LENGTH}
              value={text}
              onChange={(e) => setText(e.target.value)}
              disabled={busy}
              className="textarea"
            />
          </label>
          <div className="row-actions">
            <button
              type="submit"
              disabled={busy}
              className={`btn btn--primary btn--sm${busy ? ' btn--loading' : ''}`}
            >
              {busy ? 'Saving...' : 'Save'}
            </button>
            <button
              type="button"
              disabled={busy}
              className="btn btn--soft btn--sm"
              onClick={handleCancelEdit}
            >
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <>
          <p className="goal-row__text">{goal.text}</p>
          <div className="row-actions">
            {confirmingDelete ? (
              <>
                <span className="row-confirm-text">Delete this goal?</span>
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
              <>
                <button
                  type="button"
                  disabled={busy}
                  className="btn btn--secondary btn--sm"
                  onClick={() => {
                    setConfirmingDelete(false);
                    setEditing(true);
                  }}
                >
                  Edit
                </button>
                <button
                  type="button"
                  disabled={busy}
                  className="btn btn--danger btn--sm"
                  onClick={() => setConfirmingDelete(true)}
                >
                  Delete
                </button>
              </>
            )}
          </div>
        </>
      )}
    </li>
  );
}

export function GoalsPage() {
  const [goals, setGoals] = useState<GoalData[]>([]);
  const [loading, setLoading] = useState(true);
  const [text, setText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadGoals = useCallback(async () => {
    setLoading(true);
    try {
      const list = await fetchGoals();
      setGoals(list);
    } catch (err) {
      setError(errorMessageOf(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadGoals();
  }, [loadGoals]);

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (text.trim().length === 0) {
      setError(`Goal text must be between 1 and ${GOAL_TEXT_MAX_LENGTH} characters`);
      return;
    }

    setSubmitting(true);
    try {
      await createGoal({ text });
      setText('');
      await loadGoals();
    } catch (err) {
      setError(errorMessageOf(err));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSave(goalId: string, nextText: string) {
    setError(null);
    if (nextText.trim().length === 0) {
      const msg = `Goal text must be between 1 and ${GOAL_TEXT_MAX_LENGTH} characters`;
      setError(msg);
      throw new Error(msg);
    }

    try {
      await updateGoal(goalId, { text: nextText });
      await loadGoals();
    } catch (err) {
      setError(errorMessageOf(err));
      throw err;
    }
  }

  async function handleDelete(goalId: string) {
    setError(null);
    try {
      await deleteGoal(goalId);
      await loadGoals();
    } catch (err) {
      setError(errorMessageOf(err));
    }
  }

  return (
    <section className="glass-panel page-panel">
      <div className="page-panel__header">
        <h2>Long-Term Goals</h2>
      </div>
      <p className="page-panel__intro">
        Write motivational objectives to keep in mind. Long-Term Goals earn no Points or Coins.
      </p>
      {error && (
        <p role="alert" className="feedback feedback--error">
          {error}
        </p>
      )}

      <form className="create-form" onSubmit={(e) => void handleCreate(e)}>
        <label className="field">
          New goal (1–{GOAL_TEXT_MAX_LENGTH} characters)
          <textarea
            required
            rows={3}
            maxLength={GOAL_TEXT_MAX_LENGTH}
            placeholder="e.g., I will get an A+ this semester"
            value={text}
            onChange={(e) => setText(e.target.value)}
            className="textarea"
          />
        </label>
        <button
          type="submit"
          disabled={submitting}
          className={`btn btn--primary${submitting ? ' btn--loading' : ''}`}
        >
          {submitting ? 'Saving...' : 'Add Goal'}
        </button>
      </form>

      {loading ? (
        <p className="state-box">Loading goals...</p>
      ) : goals.length === 0 ? (
        <p className="state-box">No long-term goals yet.</p>
      ) : (
        <ul className="item-list">
          {goals.map((goal) => (
            <GoalRow
              key={goal.id}
              goal={goal}
              onSave={handleSave}
              onDelete={handleDelete}
            />
          ))}
        </ul>
      )}
    </section>
  );
}
