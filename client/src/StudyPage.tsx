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
    <div
      className="item-row study-card study-streak"
      aria-labelledby="streak-heading"
    >
      <div className="study-card__top">
        <h3 id="streak-heading" className="study-streak__heading">
          Your streak
        </h3>
        {streak && minimum && (
          <span
            className={`status-badge ${streak.todayMet ? 'status-badge--completed' : 'status-badge--pending'}`}
          >
            <span aria-hidden="true">🔥 </span>
            {pluralize(currentStreak, 'day', 'days')}
          </span>
        )}
      </div>

      {loading && !streak ? (
        <p className="state-box">Loading streak...</p>
      ) : (
        <>
          {error && (
            <div role="alert" className="feedback feedback--error">
              {error}
            </div>
          )}

          {streak && !minimum && !nextMinimum && (
            <p className="study-card__copy">Set a daily study minimum to start a streak.</p>
          )}

          {streak && minimum && (
            <div className="study-card">
              <div className="study-card__total">
                Today: <strong>{todayMinutes}</strong> / {minimum.minutes} min
              </div>

              <div
                role="progressbar"
                aria-label="Today's study progress toward daily minimum"
                aria-valuenow={todayMinutes}
                aria-valuemin={0}
                aria-valuemax={minimum.minutes}
                className="study-streak__progress"
              >
                <div
                  className={`study-streak__fill${streak.todayMet ? ' study-streak__fill--complete' : ''}`}
                  style={{
                    width: `${progressPct}%`,
                  }}
                />
              </div>

              {currentStreak === 0 ? (
                <p className="study-card__copy">
                  No streak yet. Study at least {pluralize(minimum.minutes, 'minute', 'minutes')}{' '}
                  today to start one.
                </p>
              ) : streak.streakEndsOn === 'today' ? (
                <p className="study-card__copy">
                  You met today&apos;s minimum. Your streak is {pluralize(currentStreak, 'day', 'days')}.
                </p>
              ) : (
                <p className="study-card__copy">
                  Today isn&apos;t done yet. Your {currentStreak}-day run is kept until the end of
                  today. Study{' '}
                  {pluralize(Math.max(1, minimum.minutes - todayMinutes), 'minute', 'minutes')} more
                  to extend it.
                </p>
              )}

            </div>
          )}

          {streak && nextMinimum && (
            <p className="feedback feedback--info" style={{ marginBottom: 0 }}>
              Your minimum of {pluralize(nextMinimum.minutes, 'minute', 'minutes')} applies from{' '}
              {nextMinimum.effectiveFrom}.
            </p>
          )}

          <form onSubmit={(e) => void handleSubmit(e)}>
            <label htmlFor="streak-minimum-input" className="field study-streak__label">
              Daily minimum (minutes)
            </label>
            <div className="row-actions study-streak__controls">
              <input
                id="streak-minimum-input"
                type="number"
                min={minLimit}
                max={maxLimit}
                step={1}
                value={inputValue}
                onChange={(e) => setInputValue(e.target.value)}
                aria-describedby="streak-minimum-help"
                className="input"
              />
              <button
                type="submit"
                disabled={saving}
                className={`btn btn--secondary${saving ? ' btn--loading' : ''}`}
              >
                {saving ? 'Saving...' : 'Save'}
              </button>
            </div>
            <p id="streak-minimum-help" className="study-card__date study-streak__help">
              {minLimit} to {maxLimit} minutes.
            </p>
            {formError && (
              <p role="alert" className="feedback feedback--error study-streak__feedback">
                {formError}
              </p>
            )}
            <div aria-live="polite" className="study-streak__feedback">
              {saveMessage && (
                <p className="feedback feedback--success">
                  {saveMessage}
                </p>
              )}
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
  embedded = false,
}: {
  userTimezone: string;
  onStudyPaid?: () => void | Promise<void>;
  embedded?: boolean;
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
  const [helpOpen, setHelpOpen] = useState(false);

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
      <section className={`study-page${embedded ? ' study-page--embedded' : ' glass-panel page-panel'}`}>
        {!embedded && (
          <div className="page-panel__header">
            <h2>Study Timer</h2>
          </div>
        )}
        <p className="state-box">Loading study session...</p>
      </section>
    );
  }

  return (
    <section
      className={`study-page${embedded ? ' study-page--embedded' : ' glass-panel page-panel'}`}
      aria-labelledby={embedded ? undefined : 'study-heading'}
    >
      {!embedded && (
        <div className="page-panel__header">
          <h2 id="study-heading">Study Timer</h2>
        </div>
      )}

      {/* Polite status announcements for state changes; ticking time is NOT aria-live */}
      <div aria-live="polite" className="sr-only">
        {announcement}
      </div>

      <div className="study-helpbar">
        <span className="study-helpbar__seal" aria-hidden="true">時</span>
        <div className="study-helpbar__copy">
          <strong>Study rhythm</strong>
          <span>Sessions follow your local day · {userTimezone}</span>
        </div>
        <button
          type="button"
          className="btn btn--secondary btn--sm"
          aria-haspopup="dialog"
          onClick={() => setHelpOpen(true)}
        >
          Instructions
        </button>
      </div>
      <div className="study-context">
        <span className="study-context__label">TODAY&apos;S PRACTICE</span>
        <strong>{stateData?.localDate ?? 'Your study day'}</strong>
        <span className={`study-context__status${activeSession?.state === 'ACTIVE' ? ' study-context__status--active' : ''}`}>
          {activeSession?.state === 'ACTIVE'
            ? 'Session underway'
            : activeSession?.state === 'PAUSED'
              ? 'Session paused'
              : 'Ready when you are'}
        </span>
      </div>
      {interruptedNotice && (
        <div role="status" className="feedback feedback--warning">
          Your last session was interrupted. Time up to{' '}
          <strong>{formatLocalTime(interruptedNotice.endedAt, userTimezone)}</strong> was counted.
        </div>
      )}

      {earnedMessage && (
        <div role="status" className="feedback feedback--success">
          {earnedMessage}
        </div>
      )}

      {dayEndedMessage && (
        <div role="status" className="feedback feedback--info">
          {dayEndedMessage}
        </div>
      )}

      {error && (
        <div role="alert" className="feedback feedback--error">
          {error}
        </div>
      )}

      {!activeSession ? (
        <div className="study-card study-session-card study-session-card--ready">
          <p className="study-card__total">
            Today&apos;s study total ({stateData?.localDate ?? ''}):{' '}
            <strong>{stateData?.todayMinutes ?? 0} min</strong>
          </p>
          <div className="study-card__actions">
            <button
              type="button"
              disabled={submitting}
              onClick={() => void runAction(startStudySession, 'Study session started.')}
              className={`btn btn--primary btn--lg${submitting ? ' btn--loading' : ''}`}
            >
              {submitting ? 'Starting...' : 'Start Studying!'}
            </button>
          </div>
        </div>
      ) : activeSession.state === 'ACTIVE' ? (
        <div className="study-card study-session-card study-session-card--active">
          <div className="study-card__top">
            <span className="status-badge status-badge--studying">Studying</span>
            <span className="study-card__date">{activeSession.localDate}</span>
          </div>

          <div data-testid="study-elapsed" className="study-timer__display">
            {formatDurationHms(displayedElapsedSeconds)}
          </div>

          <p className="study-card__total">
            Today&apos;s completed total ({stateData?.localDate ?? activeSession.localDate}):{' '}
            <strong>{stateData?.todayMinutes ?? 0} min</strong>
          </p>

          {heartbeatWarning && (
            <p role="status" className="feedback feedback--warning">
              {heartbeatWarning}
            </p>
          )}

          <div className="study-card__actions">
            <button
              type="button"
              disabled={submitting}
              onClick={() =>
                void runAction(pauseStudySession, 'Study session paused.', {
                  refreshWallet: true,
                  refreshStreakAfter: true,
                })
              }
              className={`btn btn--secondary${submitting ? ' btn--loading' : ''}`}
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
              className={`btn btn--primary${submitting ? ' btn--loading' : ''}`}
            >
              {submitting ? 'Working...' : 'Stop'}
            </button>
          </div>
        </div>
      ) : (
        <div className="study-card study-session-card study-session-card--paused">
          <div className="study-card__top">
            <span className="status-badge status-badge--paused">Paused</span>
            <span className="study-card__date">{activeSession.localDate}</span>
          </div>

          <div
            data-testid="study-elapsed"
            className="study-timer__display study-timer__display--paused"
          >
            {formatDurationHms(displayedElapsedSeconds)}
          </div>

          <p className="study-card__total">
            Today&apos;s study total ({stateData?.localDate ?? activeSession.localDate}):{' '}
            <strong>{stateData?.todayMinutes ?? 0} min</strong>
          </p>

          <div className="study-card__actions">
            <button
              type="button"
              disabled={submitting}
              onClick={() => void runAction(resumeStudySession, 'Study session resumed.')}
              className={`btn btn--primary${submitting ? ' btn--loading' : ''}`}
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
              className={`btn btn--secondary${submitting ? ' btn--loading' : ''}`}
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

      {helpOpen && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="study-help-title"
          onClick={() => setHelpOpen(false)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setHelpOpen(false);
          }}
        >
          <div className="modal-panel" onClick={(e) => e.stopPropagation()}>
            <div className="modal-panel__header">
              <h3 id="study-help-title">How the study timer works</h3>
            </div>
            <div className="modal-panel__body">
              <ul className="study-help__list">
                <li>
                  Start a session to track your time. You can pause and resume within the same
                  local day ({userTimezone}).
                </li>
                <li>Time is paid in Coins and Points when you pause or stop the timer.</li>
                <li>
                  A session that crosses local midnight is split at midnight; a paused session
                  cannot resume on a later day.
                </li>
                <li>The timer keeps counting while the tab is in the background.</li>
                <li>
                  After 180 continuous minutes you are asked to confirm; without a reply within 5
                  minutes the session stops at 180 minutes.
                </li>
                <li>
                  If the page loses contact for 3 minutes the session is interrupted and counted
                  up to the last heartbeat.
                </li>
                <li>
                  Streak: a day counts when you study at least your daily minimum. A change applies
                  from today and does not change earlier days.
                </li>
              </ul>
              <div className="modal-panel__actions">
                <button type="button" autoFocus className="btn btn--primary" onClick={() => setHelpOpen(false)}>
                  Got it
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      {confirmation && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="study-confirm-title"
        >
          <div className="modal-panel">
            <div className="modal-panel__header">
              <h3 id="study-confirm-title">Are you still studying?</h3>
            </div>
            <div className="modal-panel__body">
              <p>
                You have studied 180 continuous minutes. Confirm within{' '}
                <strong>{formatDurationHms(remainingConfirmSeconds ?? 0).slice(3)}</strong> or this
                session will stop at 180 minutes.
              </p>
              <div className="modal-panel__actions">
                <button
                  ref={confirmButtonRef}
                  type="button"
                  disabled={submitting}
                  onClick={() =>
                    void runAction(confirmStudySession, 'Study session confirmed and continuing.')
                  }
                  className={`btn btn--primary${submitting ? ' btn--loading' : ''}`}
                >
                  {submitting ? 'Confirming...' : "Yes, I'm still studying"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
