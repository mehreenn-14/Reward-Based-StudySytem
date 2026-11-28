import { DOMAIN_CONFIG } from '../shared/config.js';
import { formatLocalDate, nextLocalMidnight } from '../shared/timezone.js';

export const STUDY_SESSION_STATES = ['ACTIVE', 'PAUSED', 'STOPPED', 'INTERRUPTED'] as const;
export type StudySessionState = (typeof STUDY_SESSION_STATES)[number];

export interface SegmentPiece {
  localDate: string;
  startedAt: Date;
  endedAt: Date;
  minutes: number;
}

export interface ConfirmationSchedule {
  dueAt: Date;
  deadlineAt: Date;
}

export interface ActiveCutoffResolution {
  targetState: 'STOPPED' | 'INTERRUPTED';
  endedAt: Date;
  stoppedAt: Date | null;
}

const MINUTE_MS = 60_000;

/**
 * Computes floored whole minutes from an instant range (Gap C).
 * Sub-minute remainders per closed segment piece are not counted.
 */
export function floorMinutesBetween(startedAt: Date, endedAt: Date): number {
  const durationSeconds = Math.floor(Math.max(0, endedAt.getTime() - startedAt.getTime()) / 1000);
  return Math.floor(durationSeconds / 60);
}

/**
 * Splits a running segment [startedAt, endedAt] at every local midnight in `timeZone`
 * (BR-005, BR-015, AC-022). Each piece records its own local_date written at close time.
 */
export function splitSegmentAtLocalMidnights(
  startedAt: Date,
  endedAt: Date,
  timeZone: string,
): SegmentPiece[] {
  if (endedAt.getTime() <= startedAt.getTime()) {
    return [
      {
        localDate: formatLocalDate(startedAt, timeZone),
        startedAt: new Date(startedAt.getTime()),
        endedAt: new Date(startedAt.getTime()),
        minutes: 0,
      },
    ];
  }

  const pieces: SegmentPiece[] = [];
  let cursor = new Date(startedAt.getTime());

  while (cursor.getTime() < endedAt.getTime()) {
    const localDate = formatLocalDate(cursor, timeZone);
    const midnight = nextLocalMidnight(cursor, timeZone);
    const pieceEnd =
      midnight.getTime() < endedAt.getTime() ? midnight : new Date(endedAt.getTime());

    pieces.push({
      localDate,
      startedAt: cursor,
      endedAt: pieceEnd,
      minutes: floorMinutesBetween(cursor, pieceEnd),
    });

    cursor = pieceEnd;
  }

  return pieces;
}

/**
 * Computes the next 180-minute confirmation prompt window (NFR-003, Gap B).
 * Base is the last confirmed prompt timestamp (`confirmedUntil`), or the current run's start.
 */
export function computeConfirmationSchedule(
  currentRunStartedAt: Date,
  confirmedUntil: Date | null,
): ConfirmationSchedule {
  const base = confirmedUntil ?? currentRunStartedAt;
  const dueAt = new Date(base.getTime() + DOMAIN_CONFIG.STUDY_CONFIRMATION_MINUTES * MINUTE_MS);
  const deadlineAt = new Date(
    dueAt.getTime() + DOMAIN_CONFIG.STUDY_CONFIRMATION_TIMEOUT_MINUTES * MINUTE_MS,
  );
  return { dueAt, deadlineAt };
}

/**
 * Returns true strictly inside [dueAt, dueAt + 5m): accepted at 4:59, rejected at 5:00 (NFR-003).
 */
export function isInsideConfirmationWindow(now: Date, schedule: ConfirmationSchedule): boolean {
  const nowMs = now.getTime();
  return nowMs >= schedule.dueAt.getTime() && nowMs < schedule.deadlineAt.getTime();
}

/**
 * Evaluates whether an ACTIVE session must be closed due to confirmation timeout (NFR-003)
 * and/or missed heartbeats (BR-019, ADR-003).
 *
 * - Confirmation timeout (now >= dueAt + 5m) stops at `dueAt` (the 180-minute mark).
 * - Interruption (now >= lastHeartbeatAt + 3m) interrupts at `lastHeartbeatAt`.
 * - If both apply, the earlier end time is used and the state is INTERRUPTED (ADR-003).
 */
export function resolveActiveSessionCutoff(params: {
  currentRunStartedAt: Date;
  confirmedUntil: Date | null;
  lastHeartbeatAt: Date;
  now: Date;
}): ActiveCutoffResolution | null {
  const schedule = computeConfirmationSchedule(params.currentRunStartedAt, params.confirmedUntil);
  const nowMs = params.now.getTime();

  const isTimedOut = nowMs >= schedule.deadlineAt.getTime();
  const interruptedThresholdMs =
    params.lastHeartbeatAt.getTime() +
    DOMAIN_CONFIG.STUDY_INTERRUPTED_THRESHOLD_MINUTES * MINUTE_MS;
  const isInterrupted = nowMs >= interruptedThresholdMs;

  if (!isTimedOut && !isInterrupted) {
    return null;
  }

  const minFloorMs = params.currentRunStartedAt.getTime();

  if (isTimedOut && isInterrupted) {
    // ADR-003: if both timeout and interruption apply, use the earlier end time and INTERRUPTED
    const earlierMs = Math.max(
      minFloorMs,
      Math.min(schedule.dueAt.getTime(), params.lastHeartbeatAt.getTime()),
    );
    return {
      targetState: 'INTERRUPTED',
      endedAt: new Date(earlierMs),
      stoppedAt: null,
    };
  }

  if (isInterrupted) {
    return {
      targetState: 'INTERRUPTED',
      endedAt: new Date(Math.max(minFloorMs, params.lastHeartbeatAt.getTime())),
      stoppedAt: null,
    };
  }

  // Timed out at the 180-minute mark (not 5 minutes later)
  const timeoutEnd = new Date(Math.max(minFloorMs, schedule.dueAt.getTime()));
  return {
    targetState: 'STOPPED',
    endedAt: timeoutEnd,
    stoppedAt: timeoutEnd,
  };
}
