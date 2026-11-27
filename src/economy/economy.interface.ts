import { DomainError } from '../shared/errors.js';
import type { Tx } from '../shared/types.js';

export interface AwardInput {
  userId: string;
  key: string;
  points: number;
  coins: number;
  refType?: string;
  refId?: string;
}

export interface SpendCoinsInput {
  userId: string;
  key: string;
  coins: number;
  refType: string;
  refId: string;
}

export interface AppliedResult {
  applied: boolean;
}

export interface ChallengeEscrowInput {
  challengeId: string;
  senderId: string;
  recipientId: string;
  wager: number;
}

export type ChallengeSettlementOutcome =
  | { type: 'WINNER'; winnerId: string }
  | { type: 'TIE' }
  | { type: 'CANCELLED' };

export interface ResetDueResult {
  skippedUserIds: string[];
}

export interface WalletBalances {
  points: number;
  stakedPoints: number;
  totalPoints: number;
  coins: number;
}

/**
 * One row returned by the leaderboard query (ADR-004).
 * Only rank, displayName, and totalPoints are exposed to callers (enforced here, not in the controller).
 */
export interface LeaderboardRow {
  rank: number;
  displayName: string;
  totalPoints: number;
}

export type LeaderboardSnapshots = Record<string, LeaderboardRow[]>;

/**
 * Event payload published via tx.afterCommit when total_points changes (ADR-004).
 * Published only after COMMIT, never inside the transaction and never on rollback.
 */
export interface PointsChangedEvent {
  userId: string;
}

/** Callback type for PointsChanged events (ADR-001, ADR-004). */
export type PointsChangedHandler = (event: PointsChangedEvent) => void | Promise<void>;

export class InvalidEconomyAmount extends DomainError {
  constructor(message: string) {
    super('INVALID_ECONOMY_AMOUNT', message, 400);
  }
}

export class InsufficientCoins extends DomainError {
  constructor(message = 'Insufficient Coins for this purchase') {
    super('INSUFFICIENT_COINS', message, 409);
  }
}

export class InsufficientPoints extends DomainError {
  constructor(message = 'Insufficient Points for this challenge wager') {
    super('INSUFFICIENT_POINTS', message, 409);
  }
}

export class WalletNotFound extends DomainError {
  constructor(userId: string) {
    super('WALLET_NOT_FOUND', `Wallet not found for user ${userId}`, 404);
  }
}

/**
 * Public contract for EconomyService (ADR-002).
 * Both the S0 in-memory stub and the real S4 PostgreSQL implementation implement this interface.
 */
export interface EconomyService {
  // ADR-002 line 115: duplicate key returns { applied: false } with no error and no balance change.
  award(tx: Tx, input: AwardInput): Promise<AppliedResult>;

  // ADR-002 line 117: throws InsufficientCoins when coins_balance < coins; duplicate key returns { applied: false }.
  spendCoins(tx: Tx, input: SpendCoinsInput): Promise<AppliedResult>;

  // ADR-002 line 119: returns true if an award or purchase key was already recorded.
  isProcessed(tx: Tx, key: string): Promise<boolean>;

  // ADR-002 line 120 (proposed in S0, to be confirmed by B and C):
  // locks both wallets in user_id ASC order and reserves wager from points_balance; throws InsufficientPoints if either lacks wager.
  escrow(tx: Tx, challenge: ChallengeEscrowInput): Promise<void>;

  // ADR-002 line 120 (proposed in S0, to be confirmed by B and C):
  // releases both reserves; winner gets 2x wager, tie/cancel refunds each wager.
  settleEscrow(
    tx: Tx,
    challenge: ChallengeEscrowInput,
    outcome: ChallengeSettlementOutcome,
  ): Promise<void>;

  // ADR-002 line 120 (proposed in S0, to be confirmed by B and C):
  // returns SUM of AWARD points_delta with created_at in [from, to).
  earnedPoints(tx: Tx, userId: string, from: Date, to: Date): Promise<number>;

  // ADR-002 line 121: resets eligible wallets in batches (idempotent) and returns skippedUserIds holding staked Points.
  resetDue(): Promise<ResetDueResult>;

  // ADR-002 line 122: creates the Student's wallet (idempotent on userId).
  createWallet(tx: Tx, userId: string): Promise<void>;

  // S4 contract extension: read-only lookup of a Student's wallet balances. Changes nothing;
  // throws WalletNotFound if no wallet exists for userId.
  getBalances(userId: string): Promise<WalletBalances>;

  // ADR-004 (S11 contract extension): one READ COMMITTED statement returns each viewer's top 10 plus their own row.
  // Rows expose only rank, displayName, and totalPoints; connected IDs are used only as map keys.
  getLeaderboard(connectedUserIds: string[]): Promise<LeaderboardSnapshots>;
}
