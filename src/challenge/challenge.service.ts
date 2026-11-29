import type { TransactionManager } from '../data-access/tx.js';
import {
  InsufficientPoints,
  type ChallengeSettlementOutcome,
  type EconomyService,
} from '../economy/index.js';
import type { Clock } from '../shared/clock.js';
import { DOMAIN_CONFIG } from '../shared/config.js';
import { ValidationError } from '../shared/errors.js';
import type { Tx } from '../shared/types.js';
import {
  CannotChallengeSelfError,
  ChallengeExpiredError,
  ChallengeNotFoundError,
  ChallengeStateInvalidError,
} from './challenge.errors.js';
import type { ChallengeRecord, ChallengeRepository } from './challenge.repository.js';
import {
  deriveDisplayState,
  validateChallengeDeadline,
  validateChallengeWager,
  type ChallengeState,
} from './challenge.time.js';
import type { ChallengeAccountDeletion } from './index.js';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ChallengeResult = 'WON' | 'LOST' | 'TIE' | null;

export interface ChallengeDto {
  id: string;
  role: 'sender' | 'recipient';
  opponentId: string;
  wager: number;
  deadline: string;
  state: ChallengeState;
  displayState: ChallengeState;
  acceptedAt: string | null;
  result: ChallengeResult;
}

export interface SendChallengeInput {
  recipientId: unknown;
  wager: unknown;
  deadline: unknown;
}

export interface ChallengeServiceDependencies {
  txManager: TransactionManager;
  challengeRepository: ChallengeRepository;
  economyService: EconomyService;
  clock: Clock;
}

function validateUuid(raw: unknown, label: string): string {
  if (typeof raw !== 'string' || !UUID_PATTERN.test(raw.trim())) {
    throw new ValidationError(`${label} must be a valid UUID`);
  }
  return raw.trim();
}

function deriveResult(record: ChallengeRecord, viewerId: string): ChallengeResult {
  if (record.state !== 'RESOLVED') {
    return null;
  }
  if (record.winnerId === null) {
    return 'TIE';
  }
  return record.winnerId === viewerId ? 'WON' : 'LOST';
}

function toChallengeDto(
  record: ChallengeRecord,
  viewerId: string,
  now: Date,
): ChallengeDto {
  const isSender = record.senderId === viewerId;
  return {
    id: record.id,
    role: isSender ? 'sender' : 'recipient',
    opponentId: isSender ? record.recipientId : record.senderId,
    wager: record.wager,
    deadline: record.deadline.toISOString(),
    state: record.state,
    displayState: deriveDisplayState(record.state, record.deadline, now),
    acceptedAt: record.acceptedAt ? record.acceptedAt.toISOString() : null,
    result: deriveResult(record, viewerId),
  };
}

/**
 * ChallengeService (FR-010, BR-007 to BR-011, BR-018, AC-010, AC-020, ADR-001, ADR-002, ADR-003).
 * Owns `challenges` exclusively. Calls only `EconomyService` (never `UserService`).
 *
 * TODO(S15): implement cancelOpenChallengesForUser() with settleEscrow refunds on account deletion.
 */
export class ChallengeService implements ChallengeAccountDeletion {
  private readonly txManager: TransactionManager;
  private readonly challengeRepository: ChallengeRepository;
  private readonly economyService: EconomyService;
  private readonly clock: Clock;

  constructor(deps: ChallengeServiceDependencies) {
    this.txManager = deps.txManager;
    this.challengeRepository = deps.challengeRepository;
    this.economyService = deps.economyService;
    this.clock = deps.clock;
  }

  /**
   * Sends a PENDING challenge (FR-010, BR-007, BR-008, BR-018).
   * Makes zero Economy calls and checks no balances (escrow happens at acceptance).
   */
  async send(senderId: string, input: SendChallengeInput): Promise<ChallengeDto> {
    const recipientId = validateUuid(input.recipientId, 'recipientId');
    const wager = validateChallengeWager(input.wager);
    const now = this.clock.now();
    const deadline = validateChallengeDeadline(input.deadline, now);

    // BR-018, AC-020: reject self-challenge before touching the database (CHECK is the backstop).
    if (recipientId === senderId) {
      throw new CannotChallengeSelfError();
    }

    const created = await this.txManager.run(async (tx) => {
      // Expire stale unanswered PENDING challenges for this pair so they do not block new requests.
      await this.challengeRepository.expireStalePendingForPair(tx, senderId, recipientId, now);
      return this.challengeRepository.insertPendingChallenge(tx, {
        senderId,
        recipientId,
        wager,
        deadline,
        createdAt: now,
      });
    });

    return toChallengeDto(created, senderId, now);
  }

  /**
   * Recipient rejects a PENDING challenge (FR-010, BR-010).
   */
  async reject(userId: string, rawChallengeId: string): Promise<ChallengeDto> {
    const challengeId = validateUuid(rawChallengeId, 'challengeId');
    const now = this.clock.now();

    const updated = await this.txManager.run(async (tx) => {
      const rejected = await this.challengeRepository.markRejected(tx, challengeId, userId);
      if (rejected) {
        return rejected;
      }
      const existing = await this.challengeRepository.findById(tx, challengeId);
      if (!existing || existing.recipientId !== userId) {
        throw new ChallengeNotFoundError();
      }
      throw new ChallengeStateInvalidError('Only a pending challenge can be rejected');
    });

    return toChallengeDto(updated, userId, now);
  }

  /**
   * Sender cancels a PENDING challenge (BR-010). Cancelling after acceptance is rejected.
   */
  async cancel(userId: string, rawChallengeId: string): Promise<ChallengeDto> {
    const challengeId = validateUuid(rawChallengeId, 'challengeId');
    const now = this.clock.now();

    const updated = await this.txManager.run(async (tx) => {
      const cancelled = await this.challengeRepository.markCancelled(tx, challengeId, userId);
      if (cancelled) {
        return cancelled;
      }
      const existing = await this.challengeRepository.findById(tx, challengeId);
      if (!existing || existing.senderId !== userId) {
        throw new ChallengeNotFoundError();
      }
      throw new ChallengeStateInvalidError('Only a pending challenge can be cancelled');
    });

    return toChallengeDto(updated, userId, now);
  }

  /**
   * Recipient accepts a PENDING challenge and escrows wagers from both wallets atomically (BR-008, BR-009, AC-010, ADR-002).
   * Locks the challenge row FOR UPDATE first so simultaneous accepts serialise cleanly.
   */
  async accept(userId: string, rawChallengeId: string): Promise<ChallengeDto> {
    const challengeId = validateUuid(rawChallengeId, 'challengeId');
    const now = this.clock.now();

    const accepted = await this.txManager.run(async (tx) => {
      const row = await this.challengeRepository.findByIdForUpdate(tx, challengeId);
      if (!row || row.recipientId !== userId) {
        throw new ChallengeNotFoundError();
      }
      if (row.state !== 'PENDING') {
        throw new ChallengeStateInvalidError('Only a pending challenge can be accepted');
      }
      if (row.deadline.getTime() <= now.getTime()) {
        throw new ChallengeExpiredError();
      }

      // Never pass client-supplied wager or user ids — always use the locked DB row.
      try {
        await this.economyService.escrow(tx, {
          challengeId: row.id,
          senderId: row.senderId,
          recipientId: row.recipientId,
          wager: row.wager,
        });
      } catch (err) {
        if (err instanceof InsufficientPoints) {
          // Never reveal either Student's balance or which side lacks Points.
          throw new InsufficientPoints('You or your opponent do not have enough available Points');
        }
        throw err;
      }

      const updated = await this.challengeRepository.markAcceptedIfPendingAndBeforeDeadline(tx, {
        challengeId: row.id,
        recipientId: userId,
        acceptedAt: now,
      });
      if (!updated) {
        // Zero rows aborts the transaction so the escrow hold rolls back cleanly.
        throw new ChallengeStateInvalidError('Challenge could not be accepted');
      }
      return updated;
    });

    return toChallengeDto(accepted, userId, now);
  }

  async list(userId: string): Promise<ChallengeDto[]> {
    const now = this.clock.now();
    const rows = await this.challengeRepository.findForUser(
      userId,
      DOMAIN_CONFIG.CHALLENGE_LIST_LIMIT,
    );
    return rows.map((row) => toChallengeDto(row, userId, now));
  }

  /**
   * Idempotent scheduler step 1 (BR-010, BR-011, AC-010, ADR-002, ADR-003):
   * 1. Expires due PENDING challenges (no balance change).
   * 2. Settles each due ACCEPTED challenge in its own short transaction.
   *    Failure on one challenge rolls back only that transaction and does not block others.
   */
  async settleDue(): Promise<void> {
    const now = this.clock.now();

    try {
      await this.challengeRepository.expireDuePending(now);
    } catch {
      console.error('[ChallengeService] Failed to expire due pending challenges');
    }

    const dueIds = await this.challengeRepository.findDueAcceptedIds(now);
    for (const challengeId of dueIds) {
      try {
        await this.txManager.run(async (tx) => {
          // Lock the challenge row first so overlapping scheduler ticks settle at most once.
          const row = await this.challengeRepository.findByIdForUpdate(tx, challengeId);
          if (!row || row.state !== 'ACCEPTED' || row.deadline.getTime() > now.getTime()) {
            return;
          }
          if (!row.acceptedAt) {
            throw new Error(`Accepted challenge ${row.id} is missing accepted_at`);
          }

          // BR-011, ADR-002: earned Points over [accepted_at, deadline) via EconomyService.
          const senderEarned = await this.economyService.earnedPoints(
            tx,
            row.senderId,
            row.acceptedAt,
            row.deadline,
          );
          const recipientEarned = await this.economyService.earnedPoints(
            tx,
            row.recipientId,
            row.acceptedAt,
            row.deadline,
          );

          let outcome: ChallengeSettlementOutcome;
          let winnerId: string | null;
          if (senderEarned > recipientEarned) {
            outcome = { type: 'WINNER', winnerId: row.senderId };
            winnerId = row.senderId;
          } else if (recipientEarned > senderEarned) {
            outcome = { type: 'WINNER', winnerId: row.recipientId };
            winnerId = row.recipientId;
          } else {
            outcome = { type: 'TIE' };
            winnerId = null;
          }

          await this.economyService.settleEscrow(
            tx,
            {
              challengeId: row.id,
              senderId: row.senderId,
              recipientId: row.recipientId,
              wager: row.wager,
            },
            outcome,
          );

          const updated = await this.challengeRepository.markResolvedIfAccepted(
            tx,
            row.id,
            winnerId,
          );
          if (!updated) {
            throw new ChallengeStateInvalidError('Challenge could not be resolved');
          }
        });
      } catch {
        // One challenge failing must never block settling the remaining due challenges.
        console.error(`[ChallengeService] Failed to settle challenge ${challengeId}`);
      }
    }
  }

  async cancelOpenChallengesForUser(_tx: Tx, _userId: string): Promise<void> {
    // TODO(S15): cancel open PENDING/ACCEPTED challenges and refund escrowed wagers via EconomyService.settleEscrow.
  }
}
