import { useEffect, useState, type FormEvent } from 'react';
import {
  ApiError,
  createWallNote,
  deleteWallNote,
  fetchWallNotes,
  updateWallNote,
  type WallNoteData,
} from './api';

const WALL_NOTE_MAX_COUNT = 10;
const WALL_NOTE_MAX_TEXT_LENGTH = 500;

function errorMessageOf(err: unknown): string {
  if (err instanceof ApiError || err instanceof Error) {
    return err.message;
  }
  return 'Could not update your wall notes.';
}

function textLength(text: string): number {
  return Array.from(text).length;
}

export function WallNotesPanel({
  collapsed,
  onToggleCollapsed,
}: {
  collapsed: boolean;
  onToggleCollapsed: () => void;
}) {
  const [notes, setNotes] = useState<WallNoteData[]>([]);
  const [loading, setLoading] = useState(true);
  const [draft, setDraft] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [composerOpen, setComposerOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function loadNotes() {
      try {
        const result = await fetchWallNotes();
        if (!cancelled) {
          setNotes(result);
        }
      } catch (err) {
        if (!cancelled) {
          setError(errorMessageOf(err));
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    }
    void loadNotes();
    return () => {
      cancelled = true;
    };
  }, []);

  async function handleCreate(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const created = await createWallNote({ text: draft });
      setNotes((current) => [created, ...current]);
      setDraft('');
      setComposerOpen(false);
    } catch (err) {
      setError(errorMessageOf(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleUpdate(event: FormEvent, noteId: string) {
    event.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const updated = await updateWallNote(noteId, { text: editText });
      setNotes((current) => current.map((note) => (note.id === noteId ? updated : note)));
      setEditingId(null);
      setEditText('');
    } catch (err) {
      setError(errorMessageOf(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete(noteId: string) {
    setError(null);
    setBusy(true);
    try {
      await deleteWallNote(noteId);
      setNotes((current) => current.filter((note) => note.id !== noteId));
      setConfirmDeleteId(null);
    } catch (err) {
      setError(errorMessageOf(err));
    } finally {
      setBusy(false);
    }
  }

  function beginEdit(note: WallNoteData) {
    setError(null);
    setEditingId(note.id);
    setEditText(note.text);
    setConfirmDeleteId(null);
  }

  if (collapsed) {
    return (
      <section className="wall-board wall-board--collapsed" aria-label="A Tavern of Your Thoughts">
        <button
          type="button"
          className="wall-board__expand"
          aria-label="Expand A Tavern of Your Thoughts"
          aria-expanded={false}
          onClick={onToggleCollapsed}
        >
          <span className="wall-board__seal" aria-hidden="true">牆</span>
          <span className="wall-board__collapsed-title">A Tavern of Your Thoughts</span>
          <span className="wall-board__collapsed-count">{notes.length}/{WALL_NOTE_MAX_COUNT}</span>
        </button>
      </section>
    );
  }

  return (
    <section className="wall-board" aria-labelledby="wall-board-heading">
      <header className="wall-board__header">
        <span className="wall-board__seal" aria-hidden="true">牆</span>
        <div className="wall-board__heading-copy">
          <p className="wall-board__eyebrow">A quiet place to leave a thought</p>
          <h2 id="wall-board-heading" className="wall-board__title">A Tavern of Your Thoughts</h2>
        </div>
        <button
          type="button"
          className="wall-board__info"
          aria-label="What is A Tavern of Your Thoughts?"
          aria-expanded={helpOpen}
          aria-controls="wall-board-help"
          title="What is this wall for?"
          onClick={() => setHelpOpen((current) => !current)}
        >
          i
        </button>
        <button
          type="button"
          className="wall-board__collapse"
          aria-label="Minimize A Tavern of Your Thoughts"
          aria-expanded
          onClick={onToggleCollapsed}
        >
          <span aria-hidden="true">‹</span>
        </button>
        <span className="wall-board__count" aria-live="polite">
          {notes.length}/{WALL_NOTE_MAX_COUNT}
        </span>
      </header>

      <p className="wall-board__privacy">
        Private notes, just for you.
      </p>

      <p id="wall-board-help" className="wall-board__help" role="note" hidden={!helpOpen}>
        Leave yourself reminders, words of encouragement, or any thought worth keeping. Only you can see these notes.
      </p>
      {error && (
        <p role="alert" className="feedback feedback--error wall-board__error">
          {error}
        </p>
      )}

      <div className="wall-board__notes" aria-live="polite">
        {loading ? (
          <p className="wall-board__empty">Unrolling your notes…</p>
        ) : notes.length === 0 ? (
          <div className="wall-board__empty">
            <span className="wall-board__empty-seal" aria-hidden="true">札</span>
            <p>Your wall is waiting for its first note.</p>
          </div>
        ) : (
          notes.map((note, index) => (
            <article className="wall-note-card" key={note.id}>
              <span className="wall-note-card__pin" aria-hidden="true">
                {index % 2 === 0 ? '✦' : '✧'}
              </span>
              {editingId === note.id ? (
                <form onSubmit={(event) => void handleUpdate(event, note.id)}>
                  <label className="wall-note-card__label" htmlFor={`wall-note-${note.id}`}>
                    Edit note
                  </label>
                  <textarea
                    id={`wall-note-${note.id}`}
                    className="input wall-note-card__textarea"
                    value={editText}
                    onChange={(event) => {
                      if (textLength(event.target.value) <= WALL_NOTE_MAX_TEXT_LENGTH) {
                        setEditText(event.target.value);
                      }
                    }}
                    required
                    autoFocus
                  />
                  <div className="wall-note-card__form-footer">
                    <span>{textLength(editText)}/{WALL_NOTE_MAX_TEXT_LENGTH}</span>
                    <div className="wall-note-card__actions">
                      <button
                        type="button"
                        className="btn btn--soft btn--sm"
                        disabled={busy}
                        onClick={() => setEditingId(null)}
                      >
                        Cancel
                      </button>
                      <button type="submit" className="btn btn--primary btn--sm" disabled={busy}>
                        Save
                      </button>
                    </div>
                  </div>
                </form>
              ) : (
                <>
                  <p className="wall-note-card__text">{note.text}</p>
                  {confirmDeleteId === note.id ? (
                    <div className="wall-note-card__confirm">
                      <span>Remove this note?</span>
                      <button
                        type="button"
                        className="btn btn--danger btn--sm"
                        disabled={busy}
                        onClick={() => void handleDelete(note.id)}
                      >
                        Delete
                      </button>
                      <button
                        type="button"
                        className="btn btn--soft btn--sm"
                        disabled={busy}
                        onClick={() => setConfirmDeleteId(null)}
                      >
                        Keep
                      </button>
                    </div>
                  ) : (
                    <div className="wall-note-card__actions">
                      <button
                        type="button"
                        className="btn btn--soft btn--sm"
                        disabled={busy}
                        onClick={() => beginEdit(note)}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="btn btn--soft btn--sm"
                        disabled={busy}
                        onClick={() => setConfirmDeleteId(note.id)}
                      >
                        Remove
                      </button>
                    </div>
                  )}
                </>
              )}
            </article>
          ))
        )}
      </div>

      {composerOpen ? (
        <form className="wall-board__composer" onSubmit={(event) => void handleCreate(event)}>
          <label className="wall-note-card__label" htmlFor="new-wall-note">
            Write a note
          </label>
          <textarea
            id="new-wall-note"
            className="input wall-note-card__textarea"
            value={draft}
            onChange={(event) => {
              if (textLength(event.target.value) <= WALL_NOTE_MAX_TEXT_LENGTH) {
                setDraft(event.target.value);
              }
            }}
            placeholder="Write a thought, reminder, or kind word to your future self…"
            required
            autoFocus
          />
          <div className="wall-note-card__form-footer">
            <span>{textLength(draft)}/{WALL_NOTE_MAX_TEXT_LENGTH}</span>
            <div className="wall-note-card__actions">
              <button
                type="button"
                className="btn btn--soft btn--sm"
                disabled={busy}
                onClick={() => {
                  setComposerOpen(false);
                  setDraft('');
                }}
              >
                Cancel
              </button>
              <button type="submit" className="btn btn--primary btn--sm" disabled={busy}>
                {busy ? 'Saving…' : 'Pin note'}
              </button>
            </div>
          </div>
        </form>
      ) : (
        <button
          type="button"
          className="wall-board__add"
          disabled={loading || notes.length >= WALL_NOTE_MAX_COUNT}
          onClick={() => {
            setError(null);
            setComposerOpen(true);
          }}
        >
          <span aria-hidden="true">＋</span>
          {notes.length >= WALL_NOTE_MAX_COUNT ? 'Wall is full' : 'Add a note'}
        </button>
      )}
    </section>
  );
}
