import type { TransactionManager } from '../data-access/tx.js';
import type { EconomyService } from '../economy/index.js';
import type { ReminderService } from '../reminder/index.js';
import type { Clock } from '../shared/clock.js';
import { DOMAIN_CONFIG } from '../shared/config.js';
import { ValidationError } from '../shared/errors.js';
import { assertValidTimezone, formatLocalDate } from '../shared/timezone.js';
import type { Tx } from '../shared/types.js';
import {
  ConfirmationNotDueError,
  ConfirmationTooLateError,
  SessionAlreadyOpenError,
  SessionDayEndedError,
  SessionNotFoundError,
  SessionStateInvalidError,
} from './study.errors.js';
import type {
  StudyRepository,
  StudySegmentRecord,
  StudySessionRecord,
} from './study.repository.js';
import {
  computeConfirmationSchedule,
  isInsideConfirmationWindow,
  resolveActiveSessionCutoff,
  splitSegmentAtLocalMidnights,
  type SegmentPiece,
  type StudySessionState,
} from './study.timer.js';
import { calculateCurrentStreak, type StreakEndsOn } from './study.streak.js';

/** Deterministic study award key (ADR-002): study:{user_id}:{session_id}:{event_no}:{local_date}. */
export function buildStudyAwardKey(
  userId: string,
  sessionId: string,
  eventNo: number,
  localDate: string,
): string {
  return `study:${userId}:${sessionId}:${eventNo}:${localDate}`;
}

export interface StudyConfirmationDto {
  dueAt: string;
  deadlineAt: string;
}

/** Summary of one Day's award paid during a pause or stop event (BR-015). */
export interface PaymentSummaryItem {
  localDate: string;
  coinsEarned: number;
  pointsEarned: number;
}

export interface StudySessionDto {
  id: string;
  state: StudySessionState;
  startedAt: string;
  lastHeartbeatAt: string;
  confirmedUntil: string | null;
  stoppedAt: string | null;
  currentRunStartedAt: string | null;
  localDate: string;
  countedSeconds: number;
  confirmation: StudyConfirmationDto | null;
}

export interface InterruptedNoticeDto {
  sessionId: string;
  endedAt: string;
  countedSeconds: number;
  countedMinutes: number;
}

export interface DayEndedNoticeDto {
  sessionId: string;
}

export interface StudyStateResponse {
  session: StudySessionDto | null;
  serverNow: string;
  localDate: string;
  todayMinutes: number;
  /** Payments awarded at this pause/stop event (populated in S6). */
  payments?: PaymentSummaryItem[];
  interruptedNotice: InterruptedNoticeDto | null;
  dayEndedNotice: DayEndedNoticeDto | null;
}

export interface FinalizeTimedOutResult {
  finalizedCount: number;
}

/** Streak response returned by GET /api/study/streak and PUT /api/study/streak/minimum (FR-005, BR-021). */
export interface StreakResponse {
  localDate: string;
  limits: { minimumMinutes: { min: number; max: number } };
  minimum: { minutes: number; effectiveFrom: string } | null;
  nextMinimum: { minutes: number; effectiveFrom: string } | null;
  todayMinutes: number;
  todayMet: boolean;
  currentStreak: number;
  streakEndsOn: StreakEndsOn;
}

export interface StudyServiceDependencies {
  txManager: TransactionManager;
  studyRepository: StudyRepository;
  clock: Clock;
  economyService: EconomyService;
  reminderService?: ReminderService;
}

type FinalizedReason = 'INTERRUPTED' | 'TIMED_OUT' | 'DAY_ENDED' | null;

interface LazyFinalizationResult {
  openSession: StudySessionRecord | null;
  segments: StudySegmentRecord[];
  interruptedNotice: InterruptedNoticeDto | null;
  dayEndedNotice: DayEndedNoticeDto | null;
  finalizedReason: FinalizedReason;
  payments?: PaymentSummaryItem[];
}

function sumSegmentSeconds(segments: readonly StudySegmentRecord[], now: Date): number {
  let total = 0;
  for (const seg of segments) {
    const end = seg.endedAt ?? now;
    total += Math.floor(Math.max(0, end.getTime() - seg.startedAt.getTime()) / 1000);
  }
  return total;
}

function toSessionDto(
  session: StudySessionRecord,
  segments: readonly StudySegmentRecord[],
  now: Date,
  localDate: string,
): StudySessionDto {
  const openSegment =
    session.state === 'ACTIVE' ? segments.find((s) => s.endedAt === null) ?? null : null;

  let confirmation: StudyConfirmationDto | null = null;
  if (session.state === 'ACTIVE' && openSegment) {
    const schedule = computeConfirmationSchedule(openSegment.startedAt, session.confirmedUntil);
    if (isInsideConfirmationWindow(now, schedule)) {
      confirmation = {
        dueAt: schedule.dueAt.toISOString(),
        deadlineAt: schedule.deadlineAt.toISOString(),
      };
    }
  }

  return {
    id: session.id,
    state: session.state,
    startedAt: session.startedAt.toISOString(),
    lastHeartbeatAt: session.lastHeartbeatAt.toISOString(),
    confirmedUntil: session.confirmedUntil ? session.confirmedUntil.toISOString() : null,
    stoppedAt: session.stoppedAt ? session.stoppedAt.toISOString() : null,
    currentRunStartedAt: openSegment ? openSegment.startedAt.toISOString() : null,
    localDate,
    countedSeconds: sumSegmentSeconds(segments, now),
    confirmation,
  };
}

/**
 * StudyService (FR-004, NFR-003, BR-005, BR-019, ADR-001, ADR-003).
 * Owns study_sessions and study_segments exclusively.
 * Receives userId and userTimezone from request context and never calls UserService.
 *
 * S6: pays Coins and Points at each pause/stop via EconomyService.award (BR-015).
 * S7: streak settings and derived streak calculation (FR-005, BR-021).
 * TODO(S12): register finalizeTimedOut() in the minute scheduler worker when S12 lands.
 */
export class StudyService {
  private readonly txManager: TransactionManager;
  private readonly studyRepository: StudyRepository;
  private readonly clock: Clock;
  private readonly economyService: EconomyService;
  private readonly reminderService: ReminderService | undefined;

  constructor(deps: StudyServiceDependencies) {
    this.txManager = deps.txManager;
    this.studyRepository = deps.studyRepository;
    this.clock = deps.clock;
    this.economyService = deps.economyService;
    this.reminderService = deps.reminderService;
    void this.reminderService;
  }

  /**
   * Validates the daily study minimum (FR-005, BR-021, AC-005):
   * Must be a JSON whole number from STREAK_MIN_MINUTES (1) to STREAK_MAX_MINUTES (1440) inclusive.
   */
  private validateStreakMinimum(raw: unknown): number {
    if (
      typeof raw !== 'number' ||
      !Number.isFinite(raw) ||
      !Number.isInteger(raw) ||
      raw < DOMAIN_CONFIG.STREAK_MIN_MINUTES ||
      raw > DOMAIN_CONFIG.STREAK_MAX_MINUTES
    ) {
      throw new ValidationError(
        `minimumMinutes must be a whole number between ${DOMAIN_CONFIG.STREAK_MIN_MINUTES} and ${DOMAIN_CONFIG.STREAK_MAX_MINUTES}`,
      );
    }
    return raw;
  }

  /**
   * Computes the StreakResponse from settings history and closed segment Day totals (FR-005, BR-021).
   * Streaks are derived on read; no counter is stored and no Coins or Points are awarded.
   */
  private async computeStreakResponse(
    tx: Tx,
    userId: string,
    today: string,
  ): Promise<StreakResponse> {
    const limits = {
      minimumMinutes: {
        min: DOMAIN_CONFIG.STREAK_MIN_MINUTES,
        max: DOMAIN_CONFIG.STREAK_MAX_MINUTES,
      },
    };

    const history = await this.studyRepository.findStreakSettings(tx, userId);

    // If the Student has never set a minimum, return "not set" without querying segments.
    if (history.length === 0) {
      const todayMinutes = await this.studyRepository.sumTodayMinutes(tx, userId, today);
      return {
        localDate: today,
        limits,
        minimum: null,
        nextMinimum: null,
        todayMinutes,
        todayMet: false,
        currentStreak: 0,
        streakEndsOn: null,
      };
    }

    const earliestEffectiveFrom = history[0]!.effectiveFrom;
    const dayTotals = await this.studyRepository.sumSegmentMinutesByDay(
      tx,
      userId,
      earliestEffectiveFrom,
    );
    const todayMinutes = dayTotals.get(today) ?? 0;

    // Split settings history at `today` (BR-021: a change applies from the day it is made).
    // A row with effectiveFrom > today can occur if the Student changed timezone westward.
    let activeMinimum: { minutes: number; effectiveFrom: string } | null = null;
    let nextMinimum: { minutes: number; effectiveFrom: string } | null = null;

    for (const entry of history) {
      if (entry.effectiveFrom <= today) {
        activeMinimum = { minutes: entry.minutes, effectiveFrom: entry.effectiveFrom };
      } else if (!nextMinimum) {
        nextMinimum = { minutes: entry.minutes, effectiveFrom: entry.effectiveFrom };
      }
    }

    const todayMet = activeMinimum !== null && todayMinutes >= activeMinimum.minutes;
    const streak = calculateCurrentStreak(dayTotals, history, today);

    return {
      localDate: today,
      limits,
      minimum: activeMinimum,
      nextMinimum,
      todayMinutes,
      todayMet,
      currentStreak: streak.currentStreak,
      streakEndsOn: streak.endsOn,
    };
  }

  /**
   * GET /api/study/streak (FR-005, BR-005, BR-021, AC-005).
   * Derives the Student's current streak on read in their current local timezone.
   */
  async getStreak(userId: string, rawTimezone: string): Promise<StreakResponse> {
    const userTimezone = assertValidTimezone(rawTimezone);
    const now = this.clock.now();
    const today = formatLocalDate(now, userTimezone);

    return this.txManager.run(async (tx) => {
      return this.computeStreakResponse(tx, userId, today);
    });
  }

  /**
   * PUT /api/study/streak/minimum (FR-005, BR-005, BR-021, AC-005).
   * Validates minimumMinutes (1..1440) and upserts for the Student's local today.
   * Earlier Days keep the minimum that applied to them.
   */
  async setStreakMinimum(
    userId: string,
    rawTimezone: string,
    rawMinimumMinutes: unknown,
  ): Promise<StreakResponse> {
    const userTimezone = assertValidTimezone(rawTimezone);
    const minMinutes = this.validateStreakMinimum(rawMinimumMinutes);
    const now = this.clock.now();
    const today = formatLocalDate(now, userTimezone);

    return this.txManager.run(async (tx) => {
      await this.studyRepository.upsertStreakMinimum(tx, {
        userId,
        minMinutes,
        effectiveFrom: today,
      });
      return this.computeStreakResponse(tx, userId, today);
    });
  }

  async getCurrentSession(userId: string, rawTimezone: string): Promise<StudyStateResponse> {
    const userTimezone = assertValidTimezone(rawTimezone);
    const now = this.clock.now();
    const localDate = formatLocalDate(now, userTimezone);

    return this.txManager.run(async (tx) => {
      await this.studyRepository.acquireUserLock(tx, userId);
      const finalized = await this.lazyFinalizeOpenSession(tx, userId, now, userTimezone);
      const todayMinutes = await this.studyRepository.sumTodayMinutes(tx, userId, localDate);

      return {
        session: finalized.openSession
          ? toSessionDto(finalized.openSession, finalized.segments, now, localDate)
          : null,
        serverNow: now.toISOString(),
        localDate,
        todayMinutes,
        ...(finalized.payments && finalized.payments.length > 0 ? { payments: finalized.payments } : {}),
        interruptedNotice: finalized.interruptedNotice,
        dayEndedNotice: finalized.dayEndedNotice,
      };
    });
  }

  async start(userId: string, rawTimezone: string): Promise<StudyStateResponse> {
    const userTimezone = assertValidTimezone(rawTimezone);
    const now = this.clock.now();
    const localDate = formatLocalDate(now, userTimezone);

    return this.txManager.run(async (tx) => {
      await this.studyRepository.acquireUserLock(tx, userId);
      // BR-019: finalise any stale interrupted/timed-out/earlier-day session before starting
      const finalized = await this.lazyFinalizeOpenSession(tx, userId, now, userTimezone);
      if (finalized.openSession) {
        throw new SessionAlreadyOpenError();
      }

      const session = await this.studyRepository.createActiveSession(tx, {
        userId,
        timezone: userTimezone,
        now,
      });
      const firstSegment = await this.studyRepository.insertOpenSegment(tx, {
        sessionId: session.id,
        userId,
        localDate,
        startedAt: now,
      });
      const todayMinutes = await this.studyRepository.sumTodayMinutes(tx, userId, localDate);

      return {
        session: toSessionDto(session, [firstSegment], now, localDate),
        serverNow: now.toISOString(),
        localDate,
        todayMinutes,
        ...(finalized.payments && finalized.payments.length > 0 ? { payments: finalized.payments } : {}),
        interruptedNotice: finalized.interruptedNotice,
        dayEndedNotice: finalized.dayEndedNotice,
      };
    });
  }

  async pause(userId: string, rawTimezone: string): Promise<StudyStateResponse> {
    const userTimezone = assertValidTimezone(rawTimezone);
    const now = this.clock.now();
    const localDate = formatLocalDate(now, userTimezone);

    const outcome = await this.txManager.run(async (tx) => {
      await this.studyRepository.acquireUserLock(tx, userId);
      const finalized = await this.lazyFinalizeOpenSession(tx, userId, now, userTimezone);

      if (!finalized.openSession) {
        return {
          errorKind: finalized.finalizedReason ? ('STATE_INVALID' as const) : ('NOT_FOUND' as const),
          response: null,
        };
      }
      if (finalized.openSession.state !== 'ACTIVE') {
        throw new SessionStateInvalidError('Only an active study session can be paused');
      }

      const openSegment = finalized.segments.find((s) => s.endedAt === null);
      if (!openSegment) {
        throw new Error('Active study session is missing an open segment');
      }

      // BR-015, AC-022: split closed segment at local midnights in the Student's current timezone
      const pieces = splitSegmentAtLocalMidnights(openSegment.startedAt, now, userTimezone);
      await this.studyRepository.closeOpenSegmentWithPieces(tx, {
        openSegmentId: openSegment.id,
        sessionId: finalized.openSession.id,
        userId,
        pieces,
      });

      const paused = await this.studyRepository.markSessionPaused(
        tx,
        finalized.openSession.id,
        userTimezone,
      );
      const payments = await this.payTouchedDays(tx, {
        userId,
        sessionId: paused.id,
        pieces,
      });

      const updatedSegments = await this.studyRepository.findSegmentsBySessionId(tx, paused.id);
      const todayMinutes = await this.studyRepository.sumTodayMinutes(tx, userId, localDate);

      return {
        errorKind: null,
        response: {
          session: toSessionDto(paused, updatedSegments, now, localDate),
          serverNow: now.toISOString(),
          localDate,
          todayMinutes,
          payments,
          interruptedNotice: null,
          dayEndedNotice: null,
        } satisfies StudyStateResponse,
      };
    });

    if (outcome.errorKind === 'NOT_FOUND') {
      throw new SessionNotFoundError();
    }
    if (outcome.errorKind === 'STATE_INVALID') {
      throw new SessionStateInvalidError('Study session is no longer active');
    }
    return outcome.response!;
  }

  async resume(userId: string, rawTimezone: string): Promise<StudyStateResponse> {
    const userTimezone = assertValidTimezone(rawTimezone);
    const now = this.clock.now();
    const localDate = formatLocalDate(now, userTimezone);

    const outcome = await this.txManager.run(async (tx) => {
      await this.studyRepository.acquireUserLock(tx, userId);
      const finalized = await this.lazyFinalizeOpenSession(tx, userId, now, userTimezone);

      if (!finalized.openSession) {
        if (finalized.finalizedReason === 'DAY_ENDED') {
          // Commit the STOPPED transition before throwing 409 SESSION_DAY_ENDED (BR-019)
          return { errorKind: 'DAY_ENDED' as const, response: null };
        }
        return {
          errorKind: finalized.finalizedReason ? ('STATE_INVALID' as const) : ('NOT_FOUND' as const),
          response: null,
        };
      }
      if (finalized.openSession.state !== 'PAUSED') {
        throw new SessionStateInvalidError('Only a paused study session can be resumed');
      }

      const resumed = await this.studyRepository.markSessionResumed(
        tx,
        finalized.openSession.id,
        userTimezone,
        now,
      );
      await this.studyRepository.insertOpenSegment(tx, {
        sessionId: resumed.id,
        userId,
        localDate,
        startedAt: now,
      });

      const updatedSegments = await this.studyRepository.findSegmentsBySessionId(tx, resumed.id);
      const todayMinutes = await this.studyRepository.sumTodayMinutes(tx, userId, localDate);

      return {
        errorKind: null,
        response: {
          session: toSessionDto(resumed, updatedSegments, now, localDate),
          serverNow: now.toISOString(),
          localDate,
          todayMinutes,
          payments: [],
          interruptedNotice: null,
          dayEndedNotice: null,
        } satisfies StudyStateResponse,
      };
    });

    if (outcome.errorKind === 'DAY_ENDED') {
      throw new SessionDayEndedError();
    }
    if (outcome.errorKind === 'NOT_FOUND') {
      throw new SessionNotFoundError();
    }
    if (outcome.errorKind === 'STATE_INVALID') {
      throw new SessionStateInvalidError('Study session is no longer paused');
    }
    return outcome.response!;
  }

  async stop(userId: string, rawTimezone: string): Promise<StudyStateResponse> {
    const userTimezone = assertValidTimezone(rawTimezone);
    const now = this.clock.now();
    const localDate = formatLocalDate(now, userTimezone);

    const outcome = await this.txManager.run(async (tx) => {
      await this.studyRepository.acquireUserLock(tx, userId);
      const finalized = await this.lazyFinalizeOpenSession(tx, userId, now, userTimezone);

      if (!finalized.openSession) {
        return {
          errorKind: finalized.finalizedReason ? ('STATE_INVALID' as const) : ('NOT_FOUND' as const),
          response: null,
        };
      }

      let closedPieces: SegmentPiece[] = [];
      if (finalized.openSession.state === 'ACTIVE') {
        const openSegment = finalized.segments.find((s) => s.endedAt === null);
        if (!openSegment) {
          throw new Error('Active study session is missing an open segment');
        }
        // BR-015, AC-022: split closed segment at local midnights
        closedPieces = splitSegmentAtLocalMidnights(openSegment.startedAt, now, userTimezone);
        await this.studyRepository.closeOpenSegmentWithPieces(tx, {
          openSegmentId: openSegment.id,
          sessionId: finalized.openSession.id,
          userId,
          pieces: closedPieces,
        });
      }

      const stopped = await this.studyRepository.markSessionClosed(
        tx,
        finalized.openSession.id,
        'STOPPED',
        now,
      );
      const payments = await this.payTouchedDays(tx, {
        userId,
        sessionId: stopped.id,
        pieces: closedPieces,
      });

      const updatedSegments = await this.studyRepository.findSegmentsBySessionId(tx, stopped.id);
      const todayMinutes = await this.studyRepository.sumTodayMinutes(tx, userId, localDate);

      return {
        errorKind: null,
        response: {
          session: toSessionDto(stopped, updatedSegments, now, localDate),
          serverNow: now.toISOString(),
          localDate,
          todayMinutes,
          payments,
          interruptedNotice: null,
          dayEndedNotice: null,
        } satisfies StudyStateResponse,
      };
    });

    if (outcome.errorKind === 'NOT_FOUND') {
      throw new SessionNotFoundError();
    }
    if (outcome.errorKind === 'STATE_INVALID') {
      throw new SessionStateInvalidError('Study session is already closed');
    }
    return outcome.response!;
  }

  async heartbeat(userId: string, rawTimezone: string): Promise<StudyStateResponse> {
    const userTimezone = assertValidTimezone(rawTimezone);
    const now = this.clock.now();
    const localDate = formatLocalDate(now, userTimezone);

    const outcome = await this.txManager.run(async (tx) => {
      await this.studyRepository.acquireUserLock(tx, userId);
      const finalized = await this.lazyFinalizeOpenSession(tx, userId, now, userTimezone);

      if (!finalized.openSession) {
        return {
          errorKind: finalized.finalizedReason ? ('STATE_INVALID' as const) : ('NOT_FOUND' as const),
          response: null,
        };
      }
      if (finalized.openSession.state !== 'ACTIVE') {
        throw new SessionStateInvalidError('Heartbeat is only valid for an active study session');
      }

      const updated = await this.studyRepository.updateHeartbeat(
        tx,
        finalized.openSession.id,
        userTimezone,
        now,
      );
      const todayMinutes = await this.studyRepository.sumTodayMinutes(tx, userId, localDate);

      return {
        errorKind: null,
        response: {
          session: toSessionDto(updated, finalized.segments, now, localDate),
          serverNow: now.toISOString(),
          localDate,
          todayMinutes,
          payments: [],
          interruptedNotice: null,
          dayEndedNotice: null,
        } satisfies StudyStateResponse,
      };
    });

    if (outcome.errorKind === 'NOT_FOUND') {
      throw new SessionNotFoundError();
    }
    if (outcome.errorKind === 'STATE_INVALID') {
      throw new SessionStateInvalidError('Study session is no longer active');
    }
    return outcome.response!;
  }

  async confirm(userId: string, rawTimezone: string): Promise<StudyStateResponse> {
    const userTimezone = assertValidTimezone(rawTimezone);
    const now = this.clock.now();
    const localDate = formatLocalDate(now, userTimezone);

    const outcome = await this.txManager.run(async (tx) => {
      await this.studyRepository.acquireUserLock(tx, userId);
      const finalized = await this.lazyFinalizeOpenSession(tx, userId, now, userTimezone);

      if (!finalized.openSession) {
        if (finalized.finalizedReason === 'TIMED_OUT') {
          // Commit the 180-minute STOPPED close before returning 409 CONFIRMATION_TOO_LATE (NFR-003)
          return { errorKind: 'CONFIRMATION_TOO_LATE' as const, response: null };
        }
        return {
          errorKind: finalized.finalizedReason ? ('STATE_INVALID' as const) : ('NOT_FOUND' as const),
          response: null,
        };
      }
      if (finalized.openSession.state !== 'ACTIVE') {
        throw new SessionStateInvalidError('Confirmation is only valid for an active study session');
      }

      const openSegment = finalized.segments.find((s) => s.endedAt === null);
      if (!openSegment) {
        throw new Error('Active study session is missing an open segment');
      }

      const schedule = computeConfirmationSchedule(
        openSegment.startedAt,
        finalized.openSession.confirmedUntil,
      );
      if (now.getTime() < schedule.dueAt.getTime()) {
        throw new ConfirmationNotDueError();
      }
      if (!isInsideConfirmationWindow(now, schedule)) {
        return { errorKind: 'CONFIRMATION_TOO_LATE' as const, response: null };
      }

      const confirmed = await this.studyRepository.updateConfirmation(
        tx,
        finalized.openSession.id,
        userTimezone,
        schedule.dueAt,
      );
      const todayMinutes = await this.studyRepository.sumTodayMinutes(tx, userId, localDate);

      return {
        errorKind: null,
        response: {
          session: toSessionDto(confirmed, finalized.segments, now, localDate),
          serverNow: now.toISOString(),
          localDate,
          todayMinutes,
          payments: [],
          interruptedNotice: null,
          dayEndedNotice: null,
        } satisfies StudyStateResponse,
      };
    });

    if (outcome.errorKind === 'CONFIRMATION_TOO_LATE') {
      throw new ConfirmationTooLateError();
    }
    if (outcome.errorKind === 'NOT_FOUND') {
      throw new SessionNotFoundError();
    }
    if (outcome.errorKind === 'STATE_INVALID') {
      throw new SessionStateInvalidError('Study session is no longer active');
    }
    return outcome.response!;
  }

  /**
   * Idempotent scheduler hook (NFR-003, ADR-003, S12 seam).
   * Closes all ACTIVE sessions whose 180-minute confirmation window expired without confirmation.
   * Uses each session's stored IANA timezone (Gap A) so StudyService never calls UserService.
   */
  async finalizeTimedOut(): Promise<FinalizeTimedOutResult> {
    const now = this.clock.now();
    const totalWindowMs =
      (DOMAIN_CONFIG.STUDY_CONFIRMATION_MINUTES + DOMAIN_CONFIG.STUDY_CONFIRMATION_TIMEOUT_MINUTES) *
      60_000;
    const cutoffBaseBefore = new Date(now.getTime() - totalWindowMs);

    const candidates = await this.studyRepository.findTimedOutCandidates(cutoffBaseBefore);
    let finalizedCount = 0;

    for (const candidate of candidates) {
      const closed = await this.txManager.run(async (tx) => {
        await this.studyRepository.acquireUserLock(tx, candidate.session.userId);
        const session = await this.studyRepository.findOpenSessionForUserForUpdate(
          tx,
          candidate.session.userId,
        );
        if (!session || session.id !== candidate.session.id || session.state !== 'ACTIVE') {
          return false;
        }

        const segments = await this.studyRepository.findSegmentsBySessionId(tx, session.id);
        const openSegment = segments.find((s) => s.endedAt === null);
        if (!openSegment) {
          return false;
        }

        const schedule = computeConfirmationSchedule(openSegment.startedAt, session.confirmedUntil);
        if (now.getTime() < schedule.deadlineAt.getTime()) {
          return false;
        }

        const cutoff = resolveActiveSessionCutoff({
          currentRunStartedAt: openSegment.startedAt,
          confirmedUntil: session.confirmedUntil,
          lastHeartbeatAt: session.lastHeartbeatAt,
          now,
        });
        if (!cutoff) {
          return false;
        }

        // Gap A: scheduler path uses session.timezone stored on study_sessions
        const pieces = splitSegmentAtLocalMidnights(
          openSegment.startedAt,
          cutoff.endedAt,
          session.timezone,
        );
        await this.studyRepository.closeOpenSegmentWithPieces(tx, {
          openSegmentId: openSegment.id,
          sessionId: session.id,
          userId: session.userId,
          pieces,
        });
        await this.studyRepository.markSessionClosed(
          tx,
          session.id,
          cutoff.targetState,
          cutoff.stoppedAt,
        );
        await this.payTouchedDays(tx, {
          userId: session.userId,
          sessionId: session.id,
          pieces,
        });
        return true;
      });

      if (closed) {
        finalizedCount += 1;
      }
    }

    return { finalizedCount };
  }

  /**
   * Removes all study data for a Student inside UserService's account-deletion transaction
   * (AC-024, ADR-001, ADR-005). Acquires the per-user lock so finalizeTimedOut() cannot race.
   */
  async deleteAllForUser(tx: Tx, userId: string): Promise<void> {
    await this.studyRepository.acquireUserLock(tx, userId);
    await this.studyRepository.deleteAllByUserId(tx, userId);
  }

  private async lazyFinalizeOpenSession(
    tx: Tx,
    userId: string,
    now: Date,
    userTimezone: string,
  ): Promise<LazyFinalizationResult> {
    const session = await this.studyRepository.findOpenSessionForUserForUpdate(tx, userId);
    if (!session) {
      return {
        openSession: null,
        segments: [],
        interruptedNotice: null,
        dayEndedNotice: null,
        finalizedReason: null,
        payments: [],
      };
    }

    const segments = await this.studyRepository.findSegmentsBySessionId(tx, session.id);

    if (session.state === 'ACTIVE') {
      const openSegment = segments.find((s) => s.endedAt === null);
      if (!openSegment) {
        throw new Error('Active study session is missing an open segment');
      }

      const cutoff = resolveActiveSessionCutoff({
        currentRunStartedAt: openSegment.startedAt,
        confirmedUntil: session.confirmedUntil,
        lastHeartbeatAt: session.lastHeartbeatAt,
        now,
      });

      if (!cutoff) {
        return {
          openSession: session,
          segments,
          interruptedNotice: null,
          dayEndedNotice: null,
          finalizedReason: null,
          payments: [],
        };
      }

      const pieces = splitSegmentAtLocalMidnights(
        openSegment.startedAt,
        cutoff.endedAt,
        userTimezone,
      );
      await this.studyRepository.closeOpenSegmentWithPieces(tx, {
        openSegmentId: openSegment.id,
        sessionId: session.id,
        userId,
        pieces,
      });
      await this.studyRepository.markSessionClosed(
        tx,
        session.id,
        cutoff.targetState,
        cutoff.stoppedAt,
      );
      const payments = await this.payTouchedDays(tx, {
        userId,
        sessionId: session.id,
        pieces,
      });

      if (cutoff.targetState === 'INTERRUPTED') {
        const closedSegments = await this.studyRepository.findSegmentsBySessionId(tx, session.id);
        const countedSeconds = sumSegmentSeconds(closedSegments, cutoff.endedAt);
        const countedMinutes = closedSegments.reduce((sum, s) => sum + (s.minutes ?? 0), 0);

        return {
          openSession: null,
          segments: [],
          interruptedNotice: {
            sessionId: session.id,
            endedAt: cutoff.endedAt.toISOString(),
            countedSeconds,
            countedMinutes,
          },
          dayEndedNotice: null,
          finalizedReason: 'INTERRUPTED',
          payments,
        };
      }

      return {
        openSession: null,
        segments: [],
        interruptedNotice: null,
        dayEndedNotice: null,
        finalizedReason: 'TIMED_OUT',
        payments,
      };
    }

    // PAUSED session: check if local Day has changed since the pause occurred (BR-019)
    const lastSegment = segments[segments.length - 1];
    const pausedInstant = lastSegment?.endedAt ?? lastSegment?.startedAt ?? session.startedAt;
    const pauseLocalDate = formatLocalDate(pausedInstant, userTimezone);
    const currentLocalDate = formatLocalDate(now, userTimezone);

    if (pauseLocalDate !== currentLocalDate) {
      // Closed at next opportunity with no extra minutes (ADR-003)
      await this.studyRepository.markSessionClosed(tx, session.id, 'STOPPED', now);
      return {
        openSession: null,
        segments: [],
        interruptedNotice: null,
        dayEndedNotice: { sessionId: session.id },
        finalizedReason: 'DAY_ENDED',
        payments: [],
      };
    }

    return {
      openSession: session,
      segments,
      interruptedNotice: null,
      dayEndedNotice: null,
      finalizedReason: null,
      payments: [],
    };
  }

  /**
   * Computes and pays incremental study Coins and Points for each local Day touched by closed
   * segment piece(s) inside the caller's transaction (BR-015, ADR-002, ADR-003).
   * Caller must already hold the per-user advisory lock and have closed the open segment(s).
   */
  private async payTouchedDays(
    tx: Tx,
    params: {
      userId: string;
      sessionId: string;
      pieces: readonly SegmentPiece[];
    },
  ): Promise<PaymentSummaryItem[]> {
    if (params.pieces.length === 0) {
      return [];
    }

    const touchedDates = Array.from(new Set(params.pieces.map((p) => p.localDate)));
    const eventNo = await this.studyRepository.countClosedSegmentsForSession(tx, params.sessionId);
    if (eventNo <= 0) {
      return [];
    }

    const payments: PaymentSummaryItem[] = [];

    for (const localDate of touchedDates) {
      const dayMinutesTotal = await this.studyRepository.sumClosedSegmentMinutesForDay(
        tx,
        params.userId,
        localDate,
      );
      const coinsTotal = Math.floor(dayMinutesTotal / DOMAIN_CONFIG.STUDY_MINUTES_PER_COIN);
      const pointsTotal = Math.floor(dayMinutesTotal / DOMAIN_CONFIG.STUDY_MINUTES_PER_POINT);

      const paidSoFar = await this.studyRepository.getPaidSoFarForDay(tx, params.userId, localDate);
      const coinsDiff = Math.max(0, coinsTotal - paidSoFar.coinsPaid);
      const pointsDiff = Math.max(0, pointsTotal - paidSoFar.pointsPaid);

      if (coinsDiff === 0 && pointsDiff === 0) {
        continue;
      }

      const key = buildStudyAwardKey(params.userId, params.sessionId, eventNo, localDate);
      const { applied } = await this.economyService.award(tx, {
        userId: params.userId,
        key,
        points: pointsDiff,
        coins: coinsDiff,
        refType: 'STUDY',
        refId: params.sessionId,
      });

      if (applied) {
        await this.studyRepository.insertPaymentRow(tx, {
          sessionId: params.sessionId,
          userId: params.userId,
          localDate,
          eventNo,
          dayMinutesTotal,
          coinsPaid: coinsTotal,
          pointsPaid: pointsTotal,
        });
        payments.push({
          localDate,
          coinsEarned: coinsDiff,
          pointsEarned: pointsDiff,
        });
      }
    }

    return payments;
  }
}
