import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ApiError,
  confirmStudySession,
  fetchCurrentStudySession,
  pauseStudySession,
  resumeStudySession,
  sendStudyHeartbeat,
  startStudySession,
  stopStudySession,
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
  return coins > 0 || points > 0 ? { coins, points } : null;
}

function formatEarnedMessage(earned: { coins: number; points: number }): string {
  const parts: string[] = [];
  if (earned.coins > 0) {
    parts.push(`+${earned.coins} ${earned.coins === 1 ? 'Coin' : 'Coins'}`);
  }
  if (earned.points > 0) {
    parts.push(`+${earned.points} ${earned.points === 1 ? 'Point' : 'Points'}`);
  }
  return `Study earned ${parts.join(' and ')}.`;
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

  useEffect(() => {
    let cancelled = false;
    async function initialLoad() {
      setLoading(true);
      setError(null);
      try {
        const fresh = await fetchCurrentStudySession();
        if (!cancelled) {
          applyServerState(fresh);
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
    void initialLoad();
    return () => {
      cancelled = true;
    };
  }, [applyServerState, userTimezone]);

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
    options?: { refreshWallet?: boolean },
  ) {
    setError(null);
    setDayEndedMessage(null);
    setEarnedMessage(null);
    setSubmitting(true);
    try {
      const next = await action();
      applyServerState(next, { refreshWallet: options?.refreshWallet });
      setAnnouncement(successAnnouncement);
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
      <section className={embedded ? 'study-embedded' : 'glass-panel page-panel'}>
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
      className={embedded ? 'study-embedded' : 'glass-panel page-panel'}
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
        <div className="study-card">
          <p className="study-card__copy">
            Start a study session to track your time. You can pause and resume within the same local
            day ({userTimezone}).
          </p>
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
        <div className="study-card">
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
                void runAction(pauseStudySession, 'Study session paused.', { refreshWallet: true })
              }
              className={`btn btn--secondary${submitting ? ' btn--loading' : ''}`}
            >
              {submitting ? 'Working...' : 'Pause'}
            </button>
            <button
              type="button"
              disabled={submitting}
              onClick={() =>
                void runAction(stopStudySession, 'Study session stopped.', { refreshWallet: true })
              }
              className={`btn btn--primary${submitting ? ' btn--loading' : ''}`}
            >
              {submitting ? 'Working...' : 'Stop'}
            </button>
          </div>
        </div>
      ) : (
        <div className="study-card">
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
                void runAction(stopStudySession, 'Study session stopped.', { refreshWallet: true })
              }
              className={`btn btn--secondary${submitting ? ' btn--loading' : ''}`}
            >
              {submitting ? 'Working...' : 'Stop'}
            </button>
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
