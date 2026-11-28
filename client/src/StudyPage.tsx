import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  ApiError,
  confirmStudySession,
  fetchCurrentStudySession,
  fetchStudyStreak,
  pauseStudySession,
  resumeStudySession,
  sendStudyHeartbeat,
  startStudySession,
  stopStudySession,
  updateStreakMinimum,
  type StreakData,
  type StudyInterruptedNotice,
  type StudyPaymentSummaryItem,
  type StudyStateData,
} from './api';
import {
  computeConfirmationRemainingSeconds,
  computeDisplayedElapsedSeconds,
  formatDurationHms,
} from './studyTimerDisplay';

const HEARTBEAT_INTERVAL_MS = 60_000;
const CONFIRMATION_MINUTES_MS = 180 * 60_000;

function formatLocalTime(iso: string, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

function errorMessageOf(err: unknown): string {
  if (err instanceof ApiError) {
    return err.message;
  }
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message;
  }
  return 'Connection lost or request failed. Please try again.';
}

const cardStyle = {
  border: '1px solid #d1d5db',
  borderRadius: '0.5rem',
  padding: '1rem',
  marginBottom: '1rem',
  backgroundColor: '#ffffff',
  color: '#111827',
} as const;

const primaryButtonStyle = {
  padding: '0.55rem 1rem',
  fontSize: '1rem',
  fontWeight: 600,
  cursor: 'pointer',
  backgroundColor: '#1d4ed8',
  color: '#ffffff',
  border: '1px solid #1e40af',
  borderRadius: '0.375rem',
} as const;

const secondaryButtonStyle = {
  padding: '0.55rem 1rem',
  fontSize: '1rem',
  cursor: 'pointer',
  backgroundColor: '#f3f4f6',
  color: '#111827',
  border: '1px solid #9ca3af',
  borderRadius: '0.375rem',
} as const;

const badgeStyle = (bg: string, fg: string) =>
  ({
    display: 'inline-block',
    padding: '0.2rem 0.6rem',
    borderRadius: '9999px',
    fontSize: '0.85rem',
    fontWeight: 600,
    backgroundColor: bg,
    color: fg,
  }) as const;

function pluralize(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function StreakCard({
  streak,
  loading,
  error,
  onUpdated,
}: {
  streak: StreakData | null;
  loading: boolean;
  error: string | null;
  onUpdated: (next: StreakData) => void;
}) {
  const [inputValue, setInputValue] = useState('');
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);

  useEffect(() => {
    if (streak?.minimum) {
      setInputValue(String(streak.minimum.minutes));
    } else if (streak?.nextMinimum) {
      setInputValue(String(streak.nextMinimum.minutes));
    }
  }, [streak?.minimum?.minutes, streak?.nextMinimum?.minutes]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setFormError(null);
    setSaveMessage(null);

    const min = streak?.limits.minimumMinutes.min ?? 1;
    const max = streak?.limits.minimumMinutes.max ?? 1440;
    const trimmed = inputValue.trim();
    const parsed = Number(trimmed);

    if (
      trimmed.length === 0 ||
      !Number.isFinite(parsed) ||
      !Number.isInteger(parsed) ||
      parsed < min ||
      parsed > max
    ) {
      setFormError(`Enter a whole number from ${min} to ${max} minutes.`);
      return;
    }

    setSaving(true);
    try {
      const updated = await updateStreakMinimum(parsed);
      onUpdated(updated);
      setSaveMessage('Saved. Applies from today.');
    } catch (err) {
      setFormError(errorMessageOf(err));
    } finally {
      setSaving(false);
    }
  }

  const minLimit = streak?.limits.minimumMinutes.min ?? 1;
  const maxLimit = streak?.limits.minimumMinutes.max ?? 1440;
  const minimum = streak?.minimum ?? null;
  const nextMinimum = streak?.nextMinimum ?? null;
  const todayMinutes = streak?.todayMinutes ?? 0;
  const currentStreak = streak?.currentStreak ?? 0;

  const progressPct = minimum
    ? Math.min(100, Math.round((todayMinutes / minimum.minutes) * 100))
    : 0;

  return (
    <div style={cardStyle} aria-labelledby="streak-heading">
      <h3 id="streak-heading" style={{ marginTop: 0, marginBottom: '0.75rem' }}>
        Your streak
      </h3>

      {loading && !streak ? (
        <p>Loading streak...</p>
      ) : (
        <>
          {error && (
            <div role="alert" style={{ color: '#991b1b', marginBottom: '0.75rem' }}>
              {error}
            </div>
          )}

          {streak && !minimum && !nextMinimum && (
            <p style={{ marginTop: 0 }}>Set a daily study minimum to start a streak.</p>
          )}

          {streak && minimum && (
            <div style={{ marginBottom: '1rem' }}>
              <div style={{ fontSize: '1.35rem', fontWeight: 700, marginBottom: '0.5rem' }}>
                <span aria-hidden="true">🔥 </span>
                {pluralize(currentStreak, 'day', 'days')}
              </div>

              <div style={{ marginBottom: '0.4rem' }}>
                Today: <strong>{todayMinutes}</strong> / {minimum.minutes} min
              </div>

              <div
                role="progressbar"
                aria-label="Today's study progress toward daily minimum"
                aria-valuenow={todayMinutes}
                aria-valuemin={0}
                aria-valuemax={minimum.minutes}
                style={{
                  width: '100%',
                  height: '0.65rem',
                  backgroundColor: '#e5e7eb',
                  borderRadius: '9999px',
                  overflow: 'hidden',
                  marginBottom: '0.6rem',
                }}
              >
                <div
                  style={{
                    width: `${progressPct}%`,
                    height: '100%',
                    backgroundColor: streak.todayMet ? '#16a34a' : '#2563eb',
                  }}
                />
              </div>

              {currentStreak === 0 ? (
                <p style={{ margin: '0 0 0.25rem' }}>
                  No streak yet. Study at least {pluralize(minimum.minutes, 'minute', 'minutes')}{' '}
                  today to start one.
                </p>
              ) : streak.streakEndsOn === 'today' ? (
                <p style={{ margin: '0 0 0.25rem' }}>
                  You met today&apos;s minimum. Your streak is {pluralize(currentStreak, 'day', 'days')}.
                </p>
              ) : (
                <p style={{ margin: '0 0 0.25rem' }}>
                  Today isn&apos;t done yet. Your {currentStreak}-day run is kept until the end of
                  today. Study{' '}
                  {pluralize(Math.max(1, minimum.minutes - todayMinutes), 'minute', 'minutes')} more
                  to extend it.
                </p>
              )}

              <p style={{ margin: 0, fontSize: '0.85rem', color: '#4b5563' }}>
                Counts when you pause or stop the timer.
              </p>
            </div>
          )}

          {streak && nextMinimum && (
            <p style={{ margin: '0 0 0.75rem', fontSize: '0.9rem', color: '#1e3a8a' }}>
              Your minimum of {pluralize(nextMinimum.minutes, 'minute', 'minutes')} applies from{' '}
              {nextMinimum.effectiveFrom}.
            </p>
          )}

          <form onSubmit={(e) => void handleSubmit(e)}>
            <label
              htmlFor="streak-minimum-input"
              style={{ display: 'block', fontWeight: 600, marginBottom: '0.35rem' }}
            >
              Daily minimum (minutes)
            </label>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', alignItems: 'center' }}>
              <input
                id="streak-minimum-input"
                type="number"
                min={minLimit}
                max={maxLimit}
                step={1}
                value={inputValue}
                onChange={(e) => setInputValue(e.target.value)}
                aria-describedby="streak-minimum-help"
                style={{
                  width: '7rem',
                  padding: '0.45rem 0.6rem',
                  fontSize: '1rem',
                  border: '1px solid #9ca3af',
                  borderRadius: '0.375rem',
                }}
              />
              <button type="submit" disabled={saving} style={secondaryButtonStyle}>
                {saving ? 'Saving...' : 'Save'}
              </button>
            </div>
            <p
              id="streak-minimum-help"
              style={{ margin: '0.4rem 0 0', fontSize: '0.85rem', color: '#4b5563' }}
            >
              {minLimit} to {maxLimit}. A change applies from today and does not change earlier days.
            </p>
            {formError && (
              <p role="alert" style={{ margin: '0.5rem 0 0', color: '#991b1b', fontSize: '0.9rem' }}>
                {formError}
              </p>
            )}
            <div aria-live="polite" style={{ marginTop: '0.4rem', color: '#166534', fontSize: '0.9rem' }}>
              {saveMessage ?? ''}
            </div>
          </form>
        </>
      )}
    </div>
  );
}

function summarizeStudyPayments(
  payments?: readonly StudyPaymentSummaryItem[],
): { coins: number; points: number } | null {
  if (!payments || payments.length === 0) {
    return null;
  }
  let coins = 0;
  let points = 0;
  for (const item of payments) {
    coins += item.coinsEarned;
    points += item.pointsEarned;
  }
  if (coins === 0 && points === 0) {
    return null;
  }
  return { coins, points };
}

function formatEarnedMessage(earned: { coins: number; points: number }): string {
  const parts: string[] = [];
  if (earned.coins > 0) {
    parts.push(`+${earned.coins} ${earned.coins === 1 ? 'Coin' : 'Coins'}`);
  }
  if (earned.points > 0) {
    parts.push(`+${earned.points} ${earned.points === 1 ? 'Point' : 'Points'}`);
  }
  return `Earned ${parts.join(' and ')}!`;
}

export function StudyPage({
  userTimezone,
  onStudyPaid,
}: {
  userTimezone: string;
  onStudyPaid?: () => void | Promise<void>;
}) {
  const [stateData, setStateData] = useState<StudyStateData | null>(null);
  const [syncedAtMs, setSyncedAtMs] = useState<number>(() => Date.now());
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [heartbeatWarning, setHeartbeatWarning] = useState<string | null>(null);
  const [interruptedNotice, setInterruptedNotice] = useState<StudyInterruptedNotice | null>(null);
  const [dayEndedMessage, setDayEndedMessage] = useState<string | null>(null);
  const [earnedMessage, setEarnedMessage] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState<string>('');
  const [streakData, setStreakData] = useState<StreakData | null>(null);
  const [streakLoading, setStreakLoading] = useState(true);
  const [streakError, setStreakError] = useState<string | null>(null);

  const confirmButtonRef = useRef<HTMLButtonElement | null>(null);
  const confirmationTriggeredZeroRef = useRef(false);
  const previousDueKeyRef = useRef<string | null>(null);

  const activeSession =
    stateData?.session &&
    (stateData.session.state === 'ACTIVE' || stateData.session.state === 'PAUSED')
      ? stateData.session
      : null;

  const applyServerState = useCallback(
    (next: StudyStateData, options?: { keepNotice?: boolean; refreshWallet?: boolean }) => {
      const captureMs = Date.now();
      setStateData(next);
      setSyncedAtMs(captureMs);
      setNowMs(captureMs);
      setHeartbeatWarning(null);
      confirmationTriggeredZeroRef.current = false;

      if (next.interruptedNotice) {
        setInterruptedNotice(next.interruptedNotice);
      } else if (!options?.keepNotice) {
        setInterruptedNotice(null);
      }

      if (next.dayEndedNotice) {
        setDayEndedMessage(
          'Your paused study session from an earlier day was closed. Start a new session whenever you are ready.',
        );
      }

      const earned = summarizeStudyPayments(next.payments);
      if (earned) {
        setEarnedMessage(formatEarnedMessage(earned));
        void onStudyPaid?.();
      } else if (options?.refreshWallet) {
        void onStudyPaid?.();
      }
    },
    [onStudyPaid],
  );

  const syncFromServer = useCallback(
    async (options?: { announce?: string; keepNotice?: boolean }) => {
      try {
        const fresh = await fetchCurrentStudySession();
        applyServerState(fresh, { keepNotice: options?.keepNotice });
        if (options?.announce) {
          setAnnouncement(options.announce);
        }
      } catch (err) {
        setError(errorMessageOf(err));
      }
    },
    [applyServerState],
  );

  const refreshStreak = useCallback(async () => {
    try {
      const fresh = await fetchStudyStreak();
      setStreakData(fresh);
      setStreakError(null);
    } catch (err) {
      setStreakError(errorMessageOf(err));
    } finally {
      setStreakLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function initialLoad() {
      setLoading(true);
      setStreakLoading(true);
      setError(null);
      setStreakError(null);
      try {
        const [fresh, freshStreak] = await Promise.all([
          fetchCurrentStudySession(),
          fetchStudyStreak(),
        ]);
        if (!cancelled) {
          applyServerState(fresh);
          setStreakData(freshStreak);
        }
      } catch (err) {
        if (!cancelled) {
          setError(errorMessageOf(err));
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
          setStreakLoading(false);
        }
      }
    }
    void initialLoad();
    return () => {
      cancelled = true;
    };
  }, [applyServerState, userTimezone]);

  // Refresh streak when the browser tab becomes visible again
  useEffect(() => {
    function handleVisibilityForStreak() {
      if (document.visibilityState === 'visible') {
        void refreshStreak();
      }
    }
    document.addEventListener('visibilitychange', handleVisibilityForStreak);
    return () => document.removeEventListener('visibilitychange', handleVisibilityForStreak);
  }, [refreshStreak]);

  // Re-render elapsed/countdown from serverNow + local offset every second while ACTIVE
  useEffect(() => {
    if (!activeSession || activeSession.state !== 'ACTIVE') {
      return;
    }
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [activeSession]);

  // Send heartbeat every 60s while ACTIVE, and immediately when the tab becomes visible
  useEffect(() => {
    if (!activeSession || activeSession.state !== 'ACTIVE') {
      return;
    }

    let cancelled = false;

    async function beat() {
      try {
        const fresh = await sendStudyHeartbeat();
        if (!cancelled) {
          applyServerState(fresh, { keepNotice: true });
        }
      } catch (err) {
        if (cancelled) {
          return;
        }
        if (err instanceof ApiError && (err.status === 404 || err.status === 409)) {
          // Server already closed or interrupted the session; re-fetch authoritative state
          await syncFromServer({ keepNotice: true });
          return;
        }
        // Failed heartbeat shows a small warning and never stops the timer locally (BR-019)
        setHeartbeatWarning(
          'Heartbeat failed (connection issue). Your timer is still running and will retry.',
        );
      }
    }

    const intervalId = window.setInterval(() => {
      void beat();
    }, HEARTBEAT_INTERVAL_MS);

    function handleVisibilityChange() {
      if (document.visibilityState === 'visible') {
        setNowMs(Date.now());
        void beat();
      }
    }

    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [activeSession?.id, activeSession?.state, applyServerState, syncFromServer]);

  // Schedule a server check when the next 180-minute prompt falls due so the dialog opens promptly
  useEffect(() => {
    if (!activeSession || activeSession.state !== 'ACTIVE' || activeSession.confirmation) {
      return;
    }
    const baseIso = activeSession.confirmedUntil ?? activeSession.currentRunStartedAt;
    if (!baseIso || !stateData?.serverNow) {
      return;
    }
    const dueMs = Date.parse(baseIso) + CONFIRMATION_MINUTES_MS;
    const serverNowMs = Date.parse(stateData.serverNow);
    const msUntilDue = dueMs - serverNowMs;
    if (Number.isNaN(msUntilDue)) {
      return;
    }

    const delayMs = Math.max(0, msUntilDue + 250);
    const timeoutId = window.setTimeout(() => {
      void syncFromServer({ keepNotice: true });
    }, delayMs);

    return () => window.clearTimeout(timeoutId);
  }, [
    activeSession?.id,
    activeSession?.state,
    activeSession?.confirmedUntil,
    activeSession?.currentRunStartedAt,
    activeSession?.confirmation,
    stateData?.serverNow,
    syncFromServer,
  ]);

  const confirmation = activeSession?.state === 'ACTIVE' ? activeSession.confirmation : null;

  // Move focus into the 180-minute confirmation dialog when it appears (accessibility)
  useEffect(() => {
    const dueKey = confirmation ? confirmation.dueAt : null;
    if (dueKey && previousDueKeyRef.current !== dueKey) {
      confirmButtonRef.current?.focus();
      setAnnouncement('Confirmation required: are you still studying?');
    }
    previousDueKeyRef.current = dueKey;
  }, [confirmation]);

  const remainingConfirmSeconds =
    confirmation && stateData
      ? computeConfirmationRemainingSeconds({
          deadlineAtIso: confirmation.deadlineAt,
          serverNowIso: stateData.serverNow,
          syncedAtMs,
          clientNowMs: nowMs,
        })
      : null;

  // When the 5-minute confirmation countdown hits zero, let the server decide (re-fetch)
  useEffect(() => {
    if (
      confirmation &&
      remainingConfirmSeconds !== null &&
      remainingConfirmSeconds <= 0 &&
      !confirmationTriggeredZeroRef.current
    ) {
      confirmationTriggeredZeroRef.current = true;
      void syncFromServer({
        announce: 'Study session confirmation window ended. Refreshed session status.',
      });
    }
  }, [confirmation, remainingConfirmSeconds, syncFromServer]);

  async function runAction(
    action: () => Promise<StudyStateData>,
    successAnnouncement: string,
    options?: { refreshWallet?: boolean; refreshStreakAfter?: boolean },
  ) {
    setError(null);
    setDayEndedMessage(null);
    setEarnedMessage(null);
    setSubmitting(true);
    try {
      const next = await action();
      applyServerState(next, { refreshWallet: options?.refreshWallet });
      setAnnouncement(successAnnouncement);
      if (options?.refreshStreakAfter) {
        void refreshStreak();
      }
    } catch (err) {
      if (err instanceof ApiError && err.code === 'SESSION_DAY_ENDED') {
        setDayEndedMessage(
          'Your paused session was from an earlier day, so it was closed. You can start a new session.',
        );
        await syncFromServer({ keepNotice: true });
      } else if (err instanceof ApiError && err.code === 'CONFIRMATION_TOO_LATE') {
        setError(err.message);
        void onStudyPaid?.();
        await syncFromServer({ keepNotice: true });
      } else if (err instanceof ApiError && err.code === 'SESSION_ALREADY_OPEN') {
        setError(err.message);
        await syncFromServer({ keepNotice: true });
      } else {
        setError(errorMessageOf(err));
      }
    } finally {
      setSubmitting(false);
    }
  }

  const displayedElapsedSeconds = activeSession
    ? computeDisplayedElapsedSeconds({
        state: activeSession.state,
        countedSeconds: activeSession.countedSeconds,
        syncedAtMs,
        clientNowMs: nowMs,
      })
    : 0;

  if (loading) {
    return (
      <section>
        <h2>Study Timer</h2>
        <p>Loading study session...</p>
      </section>
    );
  }

  return (
    <section aria-labelledby="study-heading">
      <h2 id="study-heading">Study Timer</h2>

      {/* Polite status announcements for state changes; ticking time is NOT aria-live */}
      <div
        aria-live="polite"
        style={{
          position: 'absolute',
          width: 1,
          height: 1,
          overflow: 'hidden',
          clip: 'rect(0 0 0 0)',
          whiteSpace: 'nowrap',
        }}
      >
        {announcement}
      </div>

      {interruptedNotice && (
        <div
          role="status"
          style={{
            ...cardStyle,
            backgroundColor: '#fffbeb',
            borderColor: '#f59e0b',
            color: '#78350f',
          }}
        >
          Your last session was interrupted. Time up to{' '}
          <strong>{formatLocalTime(interruptedNotice.endedAt, userTimezone)}</strong> was counted.
        </div>
      )}

      {earnedMessage && (
        <div
          role="status"
          style={{
            ...cardStyle,
            backgroundColor: '#f0fdf4',
            borderColor: '#22c55e',
            color: '#166534',
          }}
        >
          {earnedMessage}
        </div>
      )}

      {dayEndedMessage && (
        <div
          role="status"
          style={{
            ...cardStyle,
            backgroundColor: '#eff6ff',
            borderColor: '#60a5fa',
            color: '#1e3a8a',
          }}
        >
          {dayEndedMessage}
        </div>
      )}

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

      {!activeSession ? (
        <div style={cardStyle}>
          <p style={{ marginTop: 0 }}>
            Start a study session to track your time. You can pause and resume within the same local
            day ({userTimezone}).
          </p>
          <p>
            Today&apos;s study total ({stateData?.localDate ?? ''}):{' '}
            <strong>{stateData?.todayMinutes ?? 0} min</strong>
          </p>
          <button
            type="button"
            disabled={submitting}
            onClick={() => void runAction(startStudySession, 'Study session started.')}
            style={primaryButtonStyle}
          >
            {submitting ? 'Starting...' : 'Start studying'}
          </button>
        </div>
      ) : activeSession.state === 'ACTIVE' ? (
        <div style={cardStyle}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={badgeStyle('#dcfce7', '#166534')}>Studying</span>
            <span style={{ fontSize: '0.9rem', color: '#4b5563' }}>{activeSession.localDate}</span>
          </div>

          <div
            data-testid="study-elapsed"
            style={{
              fontSize: '2.5rem',
              fontWeight: 700,
              fontVariantNumeric: 'tabular-nums',
              margin: '1rem 0',
              letterSpacing: '0.03em',
            }}
          >
            {formatDurationHms(displayedElapsedSeconds)}
          </div>

          <p style={{ margin: '0 0 1rem' }}>
            Today&apos;s completed total ({stateData?.localDate ?? activeSession.localDate}):{' '}
            <strong>{stateData?.todayMinutes ?? 0} min</strong>
          </p>

          {heartbeatWarning && (
            <p role="status" style={{ color: '#92400e', fontSize: '0.9rem' }}>
              {heartbeatWarning}
            </p>
          )}

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.75rem' }}>
            <button
              type="button"
              disabled={submitting}
              onClick={() =>
                void runAction(pauseStudySession, 'Study session paused.', {
                  refreshWallet: true,
                  refreshStreakAfter: true,
                })
              }
              style={secondaryButtonStyle}
            >
              {submitting ? 'Working...' : 'Pause'}
            </button>
            <button
              type="button"
              disabled={submitting}
              onClick={() =>
                void runAction(stopStudySession, 'Study session stopped.', {
                  refreshWallet: true,
                  refreshStreakAfter: true,
                })
              }
              style={primaryButtonStyle}
            >
              {submitting ? 'Working...' : 'Stop'}
            </button>
          </div>
        </div>
      ) : (
        <div style={cardStyle}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={badgeStyle('#fef3c7', '#92400e')}>Paused</span>
            <span style={{ fontSize: '0.9rem', color: '#4b5563' }}>{activeSession.localDate}</span>
          </div>

          <div
            data-testid="study-elapsed"
            style={{
              fontSize: '2.5rem',
              fontWeight: 700,
              fontVariantNumeric: 'tabular-nums',
              margin: '1rem 0',
              letterSpacing: '0.03em',
              color: '#4b5563',
            }}
          >
            {formatDurationHms(displayedElapsedSeconds)}
          </div>

          <p style={{ margin: '0 0 1rem' }}>
            Today&apos;s study total ({stateData?.localDate ?? activeSession.localDate}):{' '}
            <strong>{stateData?.todayMinutes ?? 0} min</strong>
          </p>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.75rem' }}>
            <button
              type="button"
              disabled={submitting}
              onClick={() => void runAction(resumeStudySession, 'Study session resumed.')}
              style={primaryButtonStyle}
            >
              {submitting ? 'Working...' : 'Resume'}
            </button>
            <button
              type="button"
              disabled={submitting}
              onClick={() =>
                void runAction(stopStudySession, 'Study session stopped.', {
                  refreshWallet: true,
                  refreshStreakAfter: true,
                })
              }
              style={secondaryButtonStyle}
            >
              {submitting ? 'Working...' : 'Stop'}
            </button>
          </div>
        </div>
      )}

      <StreakCard
        streak={streakData}
        loading={streakLoading}
        error={streakError}
        onUpdated={setStreakData}
      />

      {confirmation && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="study-confirm-title"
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
          <div
            style={{
              ...cardStyle,
              maxWidth: '24rem',
              width: '100%',
              marginBottom: 0,
            }}
          >
            <h3 id="study-confirm-title" style={{ marginTop: 0 }}>
              Are you still studying?
            </h3>
            <p>
              You have studied 180 continuous minutes. Confirm within{' '}
              <strong>
                {formatDurationHms(remainingConfirmSeconds ?? 0).slice(3)}
              </strong>{' '}
              or this session will stop at 180 minutes.
            </p>
            <button
              ref={confirmButtonRef}
              type="button"
              disabled={submitting}
              onClick={() =>
                void runAction(confirmStudySession, 'Study session confirmed and continuing.')
              }
              style={primaryButtonStyle}
            >
              {submitting ? 'Confirming...' : "Yes, I'm still studying"}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
