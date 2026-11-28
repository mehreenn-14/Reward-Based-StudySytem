import type { Tx } from '../shared/types.js';

/**
 * Public account-deletion contract for ChallengeService (BR-010, AC-024, ADR-001, ADR-002).
 *
 * PENDING (S14a/S14b — owner: Fatima):
 * When ChallengeService is implemented, it must implement this interface so UserService.deleteAccount
 * cancels all open (PENDING and ACCEPTED) challenges involving `userId` inside the orchestrator's
 * transaction and refunds both escrowed wagers via EconomyService.settleEscrow(tx, ...).
 */
export interface ChallengeAccountDeletion {
  cancelOpenChallengesForUser(tx: Tx, userId: string): Promise<void>;
}

/**
 * Temporary pending stub until S14a/S14b implements ChallengeService (owner: Fatima).
 * TODO(S14a): replace PendingChallengeAccountDeletion with the real ChallengeService in src/index.ts.
 */
export class PendingChallengeAccountDeletion implements ChallengeAccountDeletion {
  async cancelOpenChallengesForUser(_tx: Tx, _userId: string): Promise<void> {
    // Pending until S14a/S14b adds the challenges table and ChallengeService.
  }
}
