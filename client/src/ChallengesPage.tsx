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

const cardStyle = {
  border: '1px solid #d1d5db',
  borderRadius: '0.5rem',
  padding: '1rem',
  marginBottom: '1rem',
  backgroundColor: '#ffffff',
  color: '#111827',
} as const;

const primaryButtonStyle = {
  padding: '0.5rem 0.9rem',
  fontSize: '0.95rem',
  fontWeight: 600,
  cursor: 'pointer',
  backgroundColor: '#1d4ed8',
  color: '#ffffff',
  border: '1px solid #1e40af',
  borderRadius: '0.375rem',
} as const;

const secondaryButtonStyle = {
  padding: '0.5rem 0.9rem',
  fontSize: '0.95rem',
  cursor: 'pointer',
  backgroundColor: '#f3f4f6',
  color: '#111827',
  border: '1px solid #9ca3af',
  borderRadius: '0.375rem',
} as const;

const fieldStyle = {
  display: 'block',
  marginBottom: '0.75rem',
} as const;

const inputStyle = {
  display: 'block',
  width: '100%',
  padding: '0.45rem',
  marginTop: '0.25rem',
  boxSizing: 'border-box',
} as const;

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
    <section aria-labelledby="challenges-heading">
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '0.5rem',
          marginBottom: '0.75rem',
        }}
      >
        <h2 id="challenges-heading" style={{ margin: 0 }}>
          Challenges
        </h2>
        <button
          type="button"
          disabled={refreshing || submitting}
          onClick={() => void loadChallenges()}
          style={secondaryButtonStyle}
        >
          {refreshing ? 'Refreshing...' : 'Refresh'}
        </button>
      </div>

      <div aria-live="polite" style={{ marginBottom: '0.5rem', color: '#166534' }}>
        {announcement}
      </div>

      {error && (
        <div
          role="alert"
          style={{
            ...cardStyle,
            backgroundColor: '#fef2f2',
            borderColor: '#ef4444',
            color: '#991b1b',
          }}
        >
          {error}
        </div>
      )}

      <div style={cardStyle}>
        <h3 style={{ marginTop: 0 }}>New challenge</h3>
        <form onSubmit={(e) => void handleSend(e)}>
          <label style={fieldStyle} htmlFor="challenge-opponent">
            Opponent display name
            <input
              id="challenge-opponent"
              type="text"
              value={opponentName}
              onChange={(e) => setOpponentName(e.target.value)}
              aria-describedby="challenge-opponent-hint"
              style={inputStyle}
            />
          </label>
          <p id="challenge-opponent-hint" style={{ margin: '-0.4rem 0 0.75rem', fontSize: '0.85rem', color: '#4b5563' }}>
            Exact display name (case-insensitive).
          </p>

          <label style={fieldStyle} htmlFor="challenge-wager">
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
              style={inputStyle}
            />
          </label>
          <p id="challenge-wager-hint" style={{ margin: '-0.4rem 0 0.75rem', fontSize: '0.85rem', color: '#4b5563' }}>
            Whole number of at least 1 Point. Held only when accepted.
          </p>

          <label style={fieldStyle} htmlFor="challenge-deadline">
            Deadline (your time: {userTimezone})
            <input
              id="challenge-deadline"
              type="datetime-local"
              value={deadlineInput}
              onChange={(e) => setDeadlineInput(e.target.value)}
              aria-describedby="challenge-deadline-hint"
              style={inputStyle}
            />
          </label>
          <p id="challenge-deadline-hint" style={{ margin: '-0.4rem 0 0.75rem', fontSize: '0.85rem', color: '#4b5563' }}>
            {parsedDeadlineUtc ? `= ${formatUtcInstant(parsedDeadlineUtc)}. ` : ''}
            Must be before {formatUtcInstant(nextUtcMonthStart)}.
          </p>

          {formError && (
            <p role="alert" style={{ color: '#991b1b', marginBottom: '0.75rem' }}>
              {formError}
            </p>
          )}

          <button type="submit" disabled={submitting} style={primaryButtonStyle}>
            {submitting ? 'Sending...' : 'Send challenge'}
          </button>
        </form>
      </div>

      {loading ? (
        <p>Loading challenges...</p>
      ) : (
        <>
          <div style={cardStyle}>
            <h3 style={{ marginTop: 0 }}>Requests for you</h3>
            {incomingRequests.length === 0 ? (
              <p style={{ marginBottom: 0, color: '#4b5563' }}>No incoming requests.</p>
            ) : (
              <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
                {incomingRequests.map((c) => (
                  <li
                    key={c.id}
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      flexWrap: 'wrap',
                      gap: '0.5rem',
                      padding: '0.5rem 0',
                      borderTop: '1px solid #e5e7eb',
                    }}
                  >
                    <div>
                      <strong>{opponentLabel(c.opponentId)}</strong> · {pluralizePoints(c.wager)} ·
                      by {formatLocalInstant(c.deadline, userTimezone)} ({formatUtcInstant(c.deadline)})
                    </div>
                    <div style={{ display: 'flex', gap: '0.5rem' }}>
                      <button
                        type="button"
                        disabled={submitting}
                        onClick={() => setPendingAccept(c)}
                        style={primaryButtonStyle}
                      >
                        Accept
                      </button>
                      <button
                        type="button"
                        disabled={submitting}
                        onClick={() =>
                          void handleAction(() => rejectChallenge(c.id), 'Challenge rejected.')
                        }
                        style={secondaryButtonStyle}
                      >
                        Reject
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div style={cardStyle}>
            <h3 style={{ marginTop: 0 }}>Sent by you</h3>
            {sentRequests.length === 0 ? (
              <p style={{ marginBottom: 0, color: '#4b5563' }}>No pending sent challenges.</p>
            ) : (
              <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
                {sentRequests.map((c) => (
                  <li
                    key={c.id}
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      flexWrap: 'wrap',
                      gap: '0.5rem',
                      padding: '0.5rem 0',
                      borderTop: '1px solid #e5e7eb',
                    }}
                  >
                    <div>
                      <strong>{opponentLabel(c.opponentId)}</strong> · {pluralizePoints(c.wager)} ·
                      by {formatLocalInstant(c.deadline, userTimezone)} ({formatUtcInstant(c.deadline)})
                    </div>
                    <button
                      type="button"
                      disabled={submitting}
                      onClick={() =>
                        void handleAction(() => cancelChallenge(c.id), 'Challenge cancelled.')
                      }
                      style={secondaryButtonStyle}
                    >
                      Cancel
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div style={cardStyle}>
            <h3 style={{ marginTop: 0 }}>Active</h3>
            {activeChallenges.length === 0 ? (
              <p style={{ marginBottom: 0, color: '#4b5563' }}>No active challenges.</p>
            ) : (
              <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
                {activeChallenges.map((c) => (
                  <li key={c.id} style={{ padding: '0.5rem 0', borderTop: '1px solid #e5e7eb' }}>
                    <strong>{opponentLabel(c.opponentId)}</strong> · {pluralizePoints(c.wager)} ·{' '}
                    {stateLabel(c.displayState)} · ends{' '}
                    {formatLocalInstant(c.deadline, userTimezone)} ({formatUtcInstant(c.deadline)})
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div style={cardStyle}>
            <h3 style={{ marginTop: 0 }}>Past</h3>
            {pastChallenges.length === 0 ? (
              <p style={{ marginBottom: 0, color: '#4b5563' }}>No past challenges.</p>
            ) : (
              <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
                {pastChallenges.map((c) => {
                  const outcomeText = resultLabel(c.result);
                  return (
                    <li key={c.id} style={{ padding: '0.5rem 0', borderTop: '1px solid #e5e7eb' }}>
                      <strong>{opponentLabel(c.opponentId)}</strong> · {pluralizePoints(c.wager)} ·{' '}
                      {stateLabel(c.displayState)}
                      {outcomeText ? ` (${outcomeText})` : ''} ·{' '}
                      {formatLocalInstant(c.deadline, userTimezone)} ({formatUtcInstant(c.deadline)})
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </>
      )}

      {pendingAccept && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="accept-challenge-title"
          style={{
            position: 'fixed',
            inset: 0,
            backgroundColor: 'rgba(17, 24, 39, 0.6)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '1rem',
            zIndex: 50,
          }}
        >
          <div style={{ ...cardStyle, maxWidth: '24rem', width: '100%', marginBottom: 0 }}>
            <h3 id="accept-challenge-title" style={{ marginTop: 0 }}>
              Accept challenge?
            </h3>
            <p>
              Accepting holds {pluralizePoints(pendingAccept.wager)} from you and from{' '}
              <strong>{opponentLabel(pendingAccept.opponentId)}</strong> until{' '}
              {formatLocalInstant(pendingAccept.deadline, userTimezone)} (
              {formatUtcInstant(pendingAccept.deadline)}). The Student who earns more Points before
              then wins both.
            </p>
            <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
              <button
                ref={confirmAcceptBtnRef}
                type="button"
                disabled={submitting}
                onClick={() =>
                  void handleAction(() => acceptChallenge(pendingAccept.id), 'Challenge accepted.')
                }
                style={primaryButtonStyle}
              >
                {submitting ? 'Accepting...' : 'Confirm accept'}
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={() => setPendingAccept(null)}
                style={secondaryButtonStyle}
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
