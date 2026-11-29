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
    <li className={`ancient-goal-item${editing ? ' ancient-goal-item--editing' : ''}`}>
      {editing ? (
        <form className="inline-edit-form ancient-goal-form" onSubmit={(e) => void handleSave(e)}>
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
          <div className="row-actions row-actions--center">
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
          <span className="ancient-goal-item__mark" aria-hidden="true">
            ❖
          </span>
          <p className="goal-row__text ancient-goal-item__text">{goal.text}</p>
          <div className="row-actions row-actions--center">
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
    <section className="ancient-scroll-wrap" aria-labelledby="goals-scroll-heading">
      <div className="ancient-scroll">
        <div className="ancient-scroll__roller ancient-scroll__roller--top" aria-hidden="true" />
        <div className="ancient-scroll__silk ancient-scroll__silk--top" aria-hidden="true" />

        <div className="ancient-scroll__paper">
          <div className="ancient-scroll__frame">
            <div className="ancient-scroll__crest" aria-hidden="true">
              <svg viewBox="0 0 180 28" width="160" height="24" fill="none">
                <path
                  d="M6 14 H64 M116 14 H174"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                />
                <path
                  d="M72 14 C78 6, 84 6, 90 14 C96 22, 102 22, 108 14 C102 6, 96 6, 90 14 C84 22, 78 22, 72 14 Z"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  fill="rgba(225, 169, 72, 0.28)"
                />
                <circle cx="90" cy="14" r="3.2" fill="currentColor" />
              </svg>
            </div>

            <h2 id="goals-scroll-heading" className="ancient-scroll__title">
              Long-Term Goals
            </h2>
            <p className="ancient-scroll__intro">
              Write motivational objectives to keep in mind. Long-Term Goals earn no Points or
              Coins.
            </p>
            <div className="ancient-scroll__ledger" aria-live="polite">
              <span className="ancient-scroll__ledger-seal" aria-hidden="true">❖</span>
              <span className="ancient-scroll__ledger-count">
                {loading ? 'Gathering your goals...' : `${goals.length} ${goals.length === 1 ? 'intention' : 'intentions'} on your scroll`}
              </span>
              <span className="ancient-scroll__ledger-note">A quiet reminder, not a reward.</span>
            </div>

            {error && (
              <p role="alert" className="feedback feedback--error">
                {error}
              </p>
            )}

            <form className="ancient-scroll__form" onSubmit={(e) => void handleCreate(e)}>
              <div className="ancient-scroll__form-heading">
                <strong>Write your next intention</strong>
                <span>Make it personal, clear, and worth returning to.</span>
              </div>
              <label className="field ancient-scroll__label">
                New goal (1–{GOAL_TEXT_MAX_LENGTH} characters)
                <textarea
                  required
                  rows={3}
                  maxLength={GOAL_TEXT_MAX_LENGTH}
                  placeholder="e.g., I will get an A+ this semester"
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  className="textarea ancient-scroll__textarea"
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

            <div className="ancient-scroll__divider" aria-hidden="true">
              <span>◆</span>
            </div>

            {loading ? (
              <p className="state-box ancient-scroll__state">Loading goals...</p>
            ) : goals.length === 0 ? (
              <p className="state-box ancient-scroll__state">No long-term goals yet.</p>
            ) : (
              <ul className="ancient-goal-list">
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
          </div>
        </div>

        <div className="ancient-scroll__silk ancient-scroll__silk--bottom" aria-hidden="true" />
        <div className="ancient-scroll__roller ancient-scroll__roller--bottom" aria-hidden="true" />
      </div>
    </section>
  );
}
