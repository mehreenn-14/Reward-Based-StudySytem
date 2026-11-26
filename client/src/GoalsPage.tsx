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

const fieldStyle = {
  display: 'block',
  marginBottom: '0.75rem',
} as const;

const textareaStyle = {
  display: 'block',
  width: '100%',
  padding: '0.4rem',
  marginTop: '0.25rem',
  boxSizing: 'border-box',
  fontFamily: 'inherit',
  resize: 'vertical',
} as const;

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
    <li
      style={{
        border: '1px solid #d1d5db',
        padding: '0.75rem',
        marginBottom: '0.75rem',
        listStyle: 'none',
      }}
    >
      {editing ? (
        <form onSubmit={(e) => void handleSave(e)}>
          <label style={fieldStyle}>
            Goal (1–{GOAL_TEXT_MAX_LENGTH} characters)
            <textarea
              required
              rows={3}
              maxLength={GOAL_TEXT_MAX_LENGTH}
              value={text}
              onChange={(e) => setText(e.target.value)}
              disabled={busy}
              style={textareaStyle}
            />
          </label>
          <div style={{ display: 'flex', gap: '0.5rem' }}>
            <button type="submit" disabled={busy}>
              {busy ? 'Saving...' : 'Save'}
            </button>
            <button type="button" disabled={busy} onClick={handleCancelEdit}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <>
          <p style={{ margin: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
            {goal.text}
          </p>
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: '0.5rem',
              marginTop: '0.5rem',
              alignItems: 'center',
            }}
          >
            {confirmingDelete ? (
              <>
                <span>Delete this goal?</span>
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
              <>
                <button
                  type="button"
                  disabled={busy}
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
    <section>
      <h2>Long-Term Goals</h2>
      <p style={{ fontSize: '0.9rem', color: '#4b5563', marginTop: 0 }}>
        Write motivational objectives to keep in mind. Long-Term Goals earn no Points or Coins.
      </p>
      {error && <p style={{ color: '#b91c1c' }}>{error}</p>}

      <form onSubmit={(e) => void handleCreate(e)} style={{ marginBottom: '1.5rem' }}>
        <label style={fieldStyle}>
          New goal (1–{GOAL_TEXT_MAX_LENGTH} characters)
          <textarea
            required
            rows={3}
            maxLength={GOAL_TEXT_MAX_LENGTH}
            placeholder="e.g., I will get an A+ this semester"
            value={text}
            onChange={(e) => setText(e.target.value)}
            style={textareaStyle}
          />
        </label>
        <button type="submit" disabled={submitting}>
          {submitting ? 'Saving...' : 'Add Goal'}
        </button>
      </form>

      {loading ? (
        <p>Loading goals...</p>
      ) : goals.length === 0 ? (
        <p>No long-term goals yet.</p>
      ) : (
        <ul style={{ padding: 0 }}>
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
