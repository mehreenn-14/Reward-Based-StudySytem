import type { Pool } from 'pg';
import { createTransactionManager } from '../data-access/tx.js';
import type { EconomyService } from '../economy/index.js';
import type { ReminderService } from '../reminder/index.js';
import { SystemClock, type Clock } from '../shared/clock.js';
import { StudyRepository } from './study.repository.js';
import { StudyService } from './study.service.js';

export {
  ConfirmationNotDueError,
  ConfirmationTooLateError,
  SessionAlreadyOpenError,
  SessionDayEndedError,
  SessionNotFoundError,
  SessionStateInvalidError,
} from './study.errors.js';
export {
  computeConfirmationSchedule,
  floorMinutesBetween,
  isInsideConfirmationWindow,
  resolveActiveSessionCutoff,
  splitSegmentAtLocalMidnights,
  STUDY_SESSION_STATES,
  type ActiveCutoffResolution,
  type ConfirmationSchedule,
  type SegmentPiece,
  type StudySessionState,
} from './study.timer.js';
export {
  calculateCurrentStreak,
  previousDay,
  type MinimumHistoryEntry,
  type StreakEndsOn,
  type StreakResult,
} from './study.streak.js';
export {
  buildStudyAwardKey,
  StudyService,
  type DayEndedNoticeDto,
  type FinalizeTimedOutResult,
  type InterruptedNoticeDto,
  type PaymentSummaryItem,
  type StreakResponse,
  type StudyConfirmationDto,
  type StudySessionDto,
  type StudyStateResponse,
} from './study.service.js';

export interface CreateStudyServiceOptions {
  pool: Pool;
  economyService: EconomyService;
  clock?: Clock;
  reminderService?: ReminderService;
}

/**
 * Factory keeping StudyRepository internal to the study module (AGENTS.md §7).
 */
export function createStudyService(options: CreateStudyServiceOptions): StudyService {
  const txManager = createTransactionManager(options.pool);
  const studyRepository = new StudyRepository(options.pool);
  return new StudyService({
    txManager,
    studyRepository,
    clock: options.clock ?? new SystemClock(),
    economyService: options.economyService,
    reminderService: options.reminderService,
  });
}
