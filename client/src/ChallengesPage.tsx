import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  acceptChallenge,
  ApiError,
  cancelChallenge,
  fetchChallenges,
  fetchStudentDisplayNames,
  lookupStudentByDisplayName,
  rejectChallenge,
  sendChallenge,
  type ChallengeData,
} from './api';

function pluralizePoints(wager: number): string {
  return `${wager} ${wager === 1 ? 'Point' : 'Points'}`;
}

function errorMessageOf(err: unknown): string {
  if (err instanceof ApiError) {
    return err.message;
  }
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message;
  }
  return 'Request failed. Please try again.';
}

function formatUtcInstant(isoOrDate: Date | string): string {
  const d = typeof isoOrDate === 'string' ? new Date(isoOrDate) : isoOrDate;
  if (Number.isNaN(d.getTime())) {
    return String(isoOrDate);
  }
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const min = String(d.getUTCMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${min} UTC`;
}

function formatLocalInstant(iso: string, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone,
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

function startOfNextUtcMonthForUi(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0, 0));
}

function stateLabel(displayState: ChallengeData['displayState']): string {
  switch (displayState) {
    case 'PENDING':
      return 'Pending';
    case 'ACCEPTED':
      return 'Active';
    case 'REJECTED':
      return 'Rejected';
    case 'CANCELLED':
      return 'Cancelled';
    case 'EXPIRED':
      return 'Expired';
    case 'RESOLVED':
      return 'Resolved';
  }
}

function resultLabel(result: ChallengeData['result']): string | null {
  switch (result) {
    case 'WON':
      return 'Won';
    case 'LOST':
      return 'Lost';
    case 'TIE':
      return 'Tie';
    default:
      return null;
  }
}

export function ChallengesPage({ userTimezone }: { userTimezone: string }) {
  const [challenges, setChallenges] = useState<ChallengeData[]>([]);
  const [names, setNames] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');

  const [opponentName, setOpponentName] = useState('');
  const [wagerInput, setWagerInput] = useState('10');
  const [deadlineInput, setDeadlineInput] = useState('');

  const [pendingAccept, setPendingAccept] = useState<ChallengeData | null>(null);
  const confirmAcceptBtnRef = useRef<HTMLButtonElement | null>(null);

  const loadChallenges = useCallback(async (options?: { silent?: boolean }) => {
    if (!options?.silent) {
      setRefreshing(true);
    }
    setError(null);
    try {
      const list = await fetchChallenges();
      setChallenges(list);
      const uniqueIds = Array.from(new Set(list.map((c) => c.opponentId)));
      if (uniqueIds.length > 0) {
        const resolved = await fetchStudentDisplayNames(uniqueIds.slice(0, 50));
        setNames(resolved);
      } else {
        setNames({});
      }
    } catch (err) {
      setError(errorMessageOf(err));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadChallenges({ silent: true });
  }, [loadChallenges]);

  useEffect(() => {
    function handleVisibility() {
      if (document.visibilityState === 'visible') {
        void loadChallenges({ silent: true });
      }
    }
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, [loadChallenges]);

  useEffect(() => {
    if (pendingAccept) {
      confirmAcceptBtnRef.current?.focus();
    }
  }, [pendingAccept]);

  const parsedDeadlineUtc = useMemo(() => {
    if (!deadlineInput) return null;
    const d = new Date(deadlineInput);
    return Number.isNaN(d.getTime()) ? null : d;
  }, [deadlineInput]);

  const nextUtcMonthStart = useMemo(() => startOfNextUtcMonthForUi(), []);

  async function handleSend(e: FormEvent) {
    e.preventDefault();
    setFormError(null);
    setAnnouncement('');

    const trimmedName = opponentName.trim();
    if (trimmedName.length === 0) {
      setFormError('Enter your opponent display name.');
      return;
    }

    const wager = Number(wagerInput.trim());
    if (!Number.isInteger(wager) || wager < 1 || wager > 2_147_483_647) {
      setFormError('Wager must be a whole number of at least 1 Point.');
      return;
    }

    if (!parsedDeadlineUtc) {
      setFormError('Choose a valid deadline date and time.');
      return;
    }

    setSubmitting(true);
    try {
      let recipientId: string;
      try {
        const found = await lookupStudentByDisplayName(trimmedName);
        recipientId = found.studentId;
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          setFormError('No Student with that display name');
          return;
        }
        throw err;
      }

      await sendChallenge({
        recipientId,
        wager,
        deadline: parsedDeadlineUtc.toISOString(),
      });

      setOpponentName('');
      setAnnouncement('Challenge sent.');
      await loadChallenges({ silent: true });
    } catch (err) {
      setFormError(errorMessageOf(err));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleAction(
    action: () => Promise<ChallengeData>,
    successMsg: string,
  ) {
    setError(null);
    setAnnouncement('');
    setSubmitting(true);
    try {
      await action();
      setPendingAccept(null);
      setAnnouncement(successMsg);
      await loadChallenges({ silent: true });
    } catch (err) {
      setPendingAccept(null);
      setError(errorMessageOf(err));
      await loadChallenges({ silent: true });
    } finally {
      setSubmitting(false);
    }
  }

  function opponentLabel(opponentId: string): string {
    return names[opponentId] ?? 'Deleted Student';
  }

  const incomingRequests = challenges.filter(
    (c) => c.role === 'recipient' && c.displayState === 'PENDING',
  );
  const sentRequests = challenges.filter(
    (c) => c.role === 'sender' && c.displayState === 'PENDING',
  );
  const activeChallenges = challenges.filter((c) => c.displayState === 'ACCEPTED');
  const pastChallenges = challenges.filter(
    (c) => c.displayState !== 'PENDING' && c.displayState !== 'ACCEPTED',
  );

  return (
    <section className="challenge-hall" aria-labelledby="challenges-heading">
      <header className="challenge-hero">
        <div className="challenge-hero__copy">
          <span className="challenge-eyebrow">THE FRIENDLY ARENA</span>
          <h2 id="challenges-heading">Challenges</h2>
          <p>Put your Points on the line. Accept a challenge to lock the wager until the match ends.</p>
        </div>
        <button
          type="button"
          disabled={refreshing || submitting}
          onClick={() => void loadChallenges()}
          className="btn btn--soft challenge-refresh"
        >
          <span aria-hidden="true">↻</span> {refreshing ? 'Refreshing...' : 'Refresh'}
        </button>
      </header>

      <div aria-live="polite" className="challenge-announcement">
        {announcement}
      </div>

      {error && (
        <div role="alert" className="feedback feedback--error challenge-feedback">
          {error}
        </div>
      )}

      {!loading && (
        <div className="challenge-scoreboard" aria-label="Challenge overview">
          <div className="challenge-score">
            <span className="challenge-score__icon" aria-hidden="true">⚔</span>
            <span className="challenge-score__value">{activeChallenges.length}</span>
            <span className="challenge-score__label">Active matches</span>
          </div>
          <div className="challenge-score">
            <span className="challenge-score__icon" aria-hidden="true">✉</span>
            <span className="challenge-score__value">{incomingRequests.length}</span>
            <span className="challenge-score__label">Awaiting your reply</span>
          </div>
          <div className="challenge-score">
            <span className="challenge-score__icon" aria-hidden="true">♜</span>
            <span className="challenge-score__value">{sentRequests.length}</span>
            <span className="challenge-score__label">Sent requests</span>
          </div>
        </div>
      )}

      <div className="challenge-create">
        <div className="challenge-create__intro">
          <span className="challenge-create__seal" aria-hidden="true">+</span>
          <div>
            <h3>Call a friendly match</h3>
            <p>Choose a rival, set a Points wager, and agree on a deadline.</p>
          </div>
        </div>
        <form className="challenge-form" onSubmit={(e) => void handleSend(e)}>
          <label className="field" htmlFor="challenge-opponent">
            Opponent display name
            <input
              id="challenge-opponent"
              type="text"
              value={opponentName}
              onChange={(e) => setOpponentName(e.target.value)}
              aria-describedby="challenge-opponent-hint"
              className="input"
              autoComplete="off"
            />
          </label>
          <label className="field" htmlFor="challenge-wager">
            Wager (Points)
            <input
              id="challenge-wager"
              type="number"
              min={1}
              max={2147483647}
              step={1}
              value={wagerInput}
              onChange={(e) => setWagerInput(e.target.value)}
              aria-describedby="challenge-wager-hint"
              className="input"
            />
          </label>
          <label className="field challenge-form__deadline" htmlFor="challenge-deadline">
            Deadline (your time: {userTimezone})
            <input
              id="challenge-deadline"
              type="datetime-local"
              value={deadlineInput}
              onChange={(e) => setDeadlineInput(e.target.value)}
              aria-describedby="challenge-deadline-hint"
              className="input"
            />
          </label>
          <button type="submit" disabled={submitting} className="btn btn--primary challenge-submit">
            {submitting ? 'Sending...' : 'Send challenge'} <span aria-hidden="true">→</span>
          </button>
        </form>
        <div className="challenge-form__notes">
          <p id="challenge-opponent-hint">Exact display name; matching ignores letter case.</p>
          <p id="challenge-wager-hint">Whole Points only, minimum 1. Both wagers are held only when accepted.</p>
          <p id="challenge-deadline-hint">
            {parsedDeadlineUtc ? `Your deadline equals ${formatUtcInstant(parsedDeadlineUtc)}. ` : ''}
            Must be before {formatUtcInstant(nextUtcMonthStart)}.
          </p>
        </div>
        {formError && <p role="alert" className="feedback feedback--error challenge-form__error">{formError}</p>}
      </div>

      {loading ? (
        <p className="state-box">Loading your challenge board...</p>
      ) : (
        <>
          <section className="challenge-section" aria-labelledby="incoming-heading">
            <div className="challenge-section__heading">
              <div>
                <span className="challenge-section__kicker">YOUR MOVE</span>
                <h3 id="incoming-heading">Requests for you</h3>
              </div>
              <span className="challenge-count">{incomingRequests.length}</span>
            </div>
            {incomingRequests.length === 0 ? (
              <p className="challenge-empty">No incoming requests. Your next match is waiting to be made.</p>
            ) : (
              <ul className="challenge-list">
                {incomingRequests.map((c) => (
                  <li key={c.id} className="challenge-card challenge-card--incoming">
                    <div className="challenge-card__identity">
                      <span className="challenge-avatar" aria-hidden="true">
                        {opponentLabel(c.opponentId).slice(0, 1).toUpperCase()}
                      </span>
                      <div>
                        <strong>{opponentLabel(c.opponentId)}</strong>
                        <span className="challenge-card__caption">Challenged you</span>
                      </div>
                    </div>
                    <div className="challenge-card__wager">
                      <strong>{pluralizePoints(c.wager)}</strong>
                      <span>at stake</span>
                    </div>
                    <div className="challenge-card__deadline">
                      <span>Match deadline</span>
                      <strong>{formatLocalInstant(c.deadline, userTimezone)}</strong>
                      <small>{formatUtcInstant(c.deadline)}</small>
                    </div>
                    <div className="challenge-card__actions">
                      <button
                        type="button"
                        disabled={submitting}
                        onClick={() => setPendingAccept(c)}
                        className="btn btn--primary btn--sm"
                      >
                        Accept match
                      </button>
                      <button
                        type="button"
                        disabled={submitting}
                        onClick={() =>
                          void handleAction(() => rejectChallenge(c.id), 'Challenge rejected.')
                        }
                        className="btn btn--soft btn--sm"
                      >
                        Reject
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="challenge-section" aria-labelledby="sent-heading">
            <div className="challenge-section__heading">
              <div>
                <span className="challenge-section__kicker">OUT IN THE WORLD</span>
                <h3 id="sent-heading">Sent by you</h3>
              </div>
              <span className="challenge-count">{sentRequests.length}</span>
            </div>
            {sentRequests.length === 0 ? (
              <p className="challenge-empty">No pending invitations sent.</p>
            ) : (
              <ul className="challenge-list">
                {sentRequests.map((c) => (
                  <li key={c.id} className="challenge-card challenge-card--compact">
                    <div className="challenge-card__identity">
                      <span className="challenge-avatar challenge-avatar--muted" aria-hidden="true">
                        {opponentLabel(c.opponentId).slice(0, 1).toUpperCase()}
                      </span>
                      <div>
                        <strong>{opponentLabel(c.opponentId)}</strong>
                        <span className="challenge-card__caption">Waiting for a reply</span>
                      </div>
                    </div>
                    <span className="challenge-chip">{pluralizePoints(c.wager)}</span>
                    <div className="challenge-card__deadline">
                      <span>Reply by</span>
                      <strong>{formatLocalInstant(c.deadline, userTimezone)}</strong>
                      <small>{formatUtcInstant(c.deadline)}</small>
                    </div>
                    <button
                      type="button"
                      disabled={submitting}
                      onClick={() =>
                        void handleAction(() => cancelChallenge(c.id), 'Challenge cancelled.')
                      }
                      className="btn btn--soft btn--sm"
                    >
                      Cancel
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="challenge-section" aria-labelledby="active-heading">
            <div className="challenge-section__heading">
              <div>
                <span className="challenge-section__kicker">THE MATCH IS ON</span>
                <h3 id="active-heading">Active matches</h3>
              </div>
              <span className="challenge-count">{activeChallenges.length}</span>
            </div>
            {activeChallenges.length === 0 ? (
              <p className="challenge-empty">No active matches right now.</p>
            ) : (
              <ul className="challenge-list challenge-list--grid">
                {activeChallenges.map((c) => (
                  <li key={c.id} className="challenge-active-card">
                    <span className="challenge-active-card__status"><span aria-hidden="true">●</span> {stateLabel(c.displayState)}</span>
                    <div className="challenge-active-card__opponent">
                      <span className="challenge-avatar" aria-hidden="true">
                        {opponentLabel(c.opponentId).slice(0, 1).toUpperCase()}
                      </span>
                      <strong>{opponentLabel(c.opponentId)}</strong>
                    </div>
                    <div className="challenge-active-card__stake">
                      <span>Wager</span>
                      <strong>{pluralizePoints(c.wager)} each</strong>
                    </div>
                    <div className="challenge-active-card__deadline">
                      Ends {formatLocalInstant(c.deadline, userTimezone)}
                      <small>{formatUtcInstant(c.deadline)}</small>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="challenge-section challenge-section--past" aria-labelledby="past-heading">
            <div className="challenge-section__heading">
              <div>
                <span className="challenge-section__kicker">FROM THE ARCHIVES</span>
                <h3 id="past-heading">Past challenges</h3>
              </div>
              <span className="challenge-count">{pastChallenges.length}</span>
            </div>
            {pastChallenges.length === 0 ? (
              <p className="challenge-empty">Your challenge history will appear here.</p>
            ) : (
              <ul className="challenge-list">
                {pastChallenges.map((c) => {
                  const outcomeText = resultLabel(c.result);
                  return (
                    <li key={c.id} className="challenge-card challenge-card--compact challenge-card--past">
                      <div className="challenge-card__identity">
                        <span className="challenge-avatar challenge-avatar--muted" aria-hidden="true">
                          {opponentLabel(c.opponentId).slice(0, 1).toUpperCase()}
                        </span>
                        <div>
                          <strong>{opponentLabel(c.opponentId)}</strong>
                          <span className="challenge-card__caption">{formatLocalInstant(c.deadline, userTimezone)}</span>
                        </div>
                      </div>
                      <span className="challenge-chip">{pluralizePoints(c.wager)}</span>
                      <span className={`challenge-result${c.result === 'WON' ? ' challenge-result--won' : c.result === 'LOST' ? ' challenge-result--lost' : ''}`}>
                        {outcomeText ?? stateLabel(c.displayState)}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </>
      )}

      {pendingAccept && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="accept-challenge-title"
          className="challenge-dialog"
        >
          <div className="challenge-dialog__card">
            <span className="challenge-dialog__crest" aria-hidden="true">⚔</span>
            <h3 id="accept-challenge-title">Accept challenge?</h3>
            <p className="challenge-dialog__copy">
              Accepting holds {pluralizePoints(pendingAccept.wager)} from you and from{' '}
              <strong>{opponentLabel(pendingAccept.opponentId)}</strong> until{' '}
              {formatLocalInstant(pendingAccept.deadline, userTimezone)} (
              {formatUtcInstant(pendingAccept.deadline)}). The Student who earns more Points before
              then wins both.
            </p>
            <div className="challenge-dialog__actions">
              <button
                ref={confirmAcceptBtnRef}
                type="button"
                disabled={submitting}
                onClick={() =>
                  void handleAction(() => acceptChallenge(pendingAccept.id), 'Challenge accepted.')
                }
                className="btn btn--primary"
              >
                {submitting ? 'Accepting...' : 'Confirm accept'}
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={() => setPendingAccept(null)}
                className="btn btn--soft"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
