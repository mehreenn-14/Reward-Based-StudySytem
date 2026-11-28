import type { Pool } from 'pg';
import { createTransactionManager } from '../data-access/tx.js';
import type { EconomyService } from '../economy/index.js';
import { SystemClock, type Clock } from '../shared/clock.js';
import type { Tx } from '../shared/types.js';
import { ChallengeRepository } from './challenge.repository.js';
import { ChallengeService } from './challenge.service.js';

export {
  CannotChallengeSelfError,
  ChallengeExpiredError,
  ChallengeNotFoundError,
  ChallengeStateInvalidError,
  OpenChallengeExistsError,
  StudentNotFoundError,
} from './challenge.errors.js';
export {
  deriveDisplayState,
  startOfNextUtcMonth,
  validateChallengeDeadline,
  validateChallengeWager,
  type ChallengeState,
} from './challenge.time.js';
export {
  ChallengeService,
  type ChallengeDto,
  type ChallengeResult,
  type ChallengeServiceDependencies,
  type SendChallengeInput,
} from './challenge.service.js';

/**
 * Public account-deletion contract for ChallengeService (BR-010, AC-024, ADR-001, ADR-002).
 */
export interface ChallengeAccountDeletion {
  cancelOpenChallengesForUser(tx: Tx, userId: string): Promise<void>;
}

/**
 * Temporary pending stub until S15 account-deletion cancellation is wired.
 */
export class PendingChallengeAccountDeletion implements ChallengeAccountDeletion {
  async cancelOpenChallengesForUser(_tx: Tx, _userId: string): Promise<void> {
    // Pending until S14a/S14b adds the challenges table and ChallengeService.
  }
}

export interface CreateChallengeServiceOptions {
  pool: Pool;
  economyService: EconomyService;
  clock?: Clock;
}

/**
 * Factory keeping ChallengeRepository internal to the challenge module (AGENTS.md §7).
 */
export function createChallengeService(options: CreateChallengeServiceOptions): ChallengeService {
  const txManager = createTransactionManager(options.pool);
  const challengeRepository = new ChallengeRepository(options.pool);
  return new ChallengeService({
    txManager,
    challengeRepository,
    economyService: options.economyService,
    clock: options.clock ?? new SystemClock(),
  });
}
