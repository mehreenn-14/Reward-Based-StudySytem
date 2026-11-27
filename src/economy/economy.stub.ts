import { SystemClock, type Clock } from '../shared/clock.js';
import type { Tx } from '../shared/types.js';
import {
  InsufficientCoins,
  InsufficientPoints,
  WalletNotFound,
  type AppliedResult,
  type AwardInput,
  type ChallengeEscrowInput,
  type ChallengeSettlementOutcome,
  type EconomyService,
  type LeaderboardSnapshots,
  type ResetDueResult,
  type SpendCoinsInput,
} from './economy.interface.js';

export interface StubWalletState {
  pointsBalance: number;
  reservedPoints: number;
  coinsBalance: number;
}

interface StubAwardRecord {
  userId: string;
  points: number;
  createdAt: Date;
}

/**
 * In-memory stub implementing EconomyService for slices developed before S4 merges (plan.md §7).
 * Full behaviour for createWallet, award, spendCoins and isProcessed; minimal contract-tested
 * behaviour for escrow, settleEscrow, earnedPoints and resetDue.
 */
export class InMemoryEconomyService implements EconomyService {
  private readonly wallets = new Map<string, StubWalletState>();
  private readonly processedKeys = new Set<string>();
  private readonly awards: StubAwardRecord[] = [];
  private readonly clock: Clock;

  constructor(clock: Clock = new SystemClock()) {
    this.clock = clock;
  }

  async createWallet(_tx: Tx, userId: string): Promise<void> {
    if (!this.wallets.has(userId)) {
      this.wallets.set(userId, {
        pointsBalance: 0,
        reservedPoints: 0,
        coinsBalance: 0,
      });
    }
  }

  async award(_tx: Tx, input: AwardInput): Promise<AppliedResult> {
    if (this.processedKeys.has(input.key)) {
      return { applied: false };
    }

    const wallet = this.requireWallet(input.userId);
    wallet.pointsBalance += input.points;
    wallet.coinsBalance += input.coins;
    this.processedKeys.add(input.key);
    this.awards.push({
      userId: input.userId,
      points: input.points,
      createdAt: this.clock.now(),
    });
    return { applied: true };
  }

  async spendCoins(_tx: Tx, input: SpendCoinsInput): Promise<AppliedResult> {
    if (this.processedKeys.has(input.key)) {
      return { applied: false };
    }

    const wallet = this.requireWallet(input.userId);
    if (wallet.coinsBalance < input.coins) {
      throw new InsufficientCoins();
    }

    wallet.coinsBalance -= input.coins;
    this.processedKeys.add(input.key);
    return { applied: true };
  }

  async isProcessed(_tx: Tx, key: string): Promise<boolean> {
    return this.processedKeys.has(key);
  }

  async escrow(_tx: Tx, challenge: ChallengeEscrowInput): Promise<void> {
    const sender = this.requireWallet(challenge.senderId);
    const recipient = this.requireWallet(challenge.recipientId);

    if (sender.pointsBalance < challenge.wager || recipient.pointsBalance < challenge.wager) {
      throw new InsufficientPoints();
    }

    sender.pointsBalance -= challenge.wager;
    sender.reservedPoints += challenge.wager;
    recipient.pointsBalance -= challenge.wager;
    recipient.reservedPoints += challenge.wager;
  }

  async settleEscrow(
    _tx: Tx,
    challenge: ChallengeEscrowInput,
    outcome: ChallengeSettlementOutcome,
  ): Promise<void> {
    const sender = this.requireWallet(challenge.senderId);
    const recipient = this.requireWallet(challenge.recipientId);

    sender.reservedPoints -= challenge.wager;
    recipient.reservedPoints -= challenge.wager;

    if (outcome.type === 'WINNER') {
      const winner = outcome.winnerId === challenge.senderId ? sender : recipient;
      winner.pointsBalance += 2 * challenge.wager;
    } else {
      sender.pointsBalance += challenge.wager;
      recipient.pointsBalance += challenge.wager;
    }
  }

  async earnedPoints(_tx: Tx, userId: string, from: Date, to: Date): Promise<number> {
    const fromMs = from.getTime();
    const toMs = to.getTime();
    let total = 0;
    for (const record of this.awards) {
      const ts = record.createdAt.getTime();
      if (record.userId === userId && ts >= fromMs && ts < toMs) {
        total += record.points;
      }
    }
    return total;
  }

  async resetDue(): Promise<ResetDueResult> {
    const skippedUserIds: string[] = [];
    for (const [userId, wallet] of this.wallets.entries()) {
      if (wallet.reservedPoints > 0) {
        skippedUserIds.push(userId);
      } else {
        wallet.pointsBalance = 0;
      }
    }
    return { skippedUserIds };
  }

  async getLeaderboard(_connectedUserIds: string[]): Promise<LeaderboardSnapshots> {
    // Stub: no database available; callers that need a real leaderboard use PgEconomyService.
    return {};
  }

  /** Inspection helper for tests (not part of the EconomyService interface). */
  getWalletState(userId: string): StubWalletState | undefined {
    const wallet = this.wallets.get(userId);
    return wallet ? { ...wallet } : undefined;
  }

  private requireWallet(userId: string): StubWalletState {
    const wallet = this.wallets.get(userId);
    if (!wallet) {
      throw new WalletNotFound(userId);
    }
    return wallet;
  }
}
