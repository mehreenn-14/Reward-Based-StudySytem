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
                void runAction(pauseStudySession, 'Study session paused.', { refreshWallet: true })
              }
              style={secondaryButtonStyle}
            >
              {submitting ? 'Working...' : 'Pause'}
            </button>
            <button
              type="button"
              disabled={submitting}
              onClick={() =>
                void runAction(stopStudySession, 'Study session stopped.', { refreshWallet: true })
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
                void runAction(stopStudySession, 'Study session stopped.', { refreshWallet: true })
              }
              style={secondaryButtonStyle}
            >
              {submitting ? 'Working...' : 'Stop'}
            </button>
          </div>
        </div>
      )}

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
