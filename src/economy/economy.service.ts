import type { Pool } from 'pg';
import { withTransaction } from '../data-access/tx.js';
import { SystemClock, type Clock } from '../shared/clock.js';
import { DomainError } from '../shared/errors.js';
import { DOMAIN_CONFIG } from '../shared/config.js';
import type { Tx } from '../shared/types.js';
import {
  InsufficientCoins,
  InvalidEconomyAmount,
  WalletNotFound,
  type AppliedResult,
  type AwardInput,
  type ChallengeEscrowInput,
  type ChallengeSettlementOutcome,
  type EconomyService,
  type LeaderboardSnapshots,
  type PointsChangedEvent,
  type PointsChangedHandler,
  type ResetDueResult,
  type SpendCoinsInput,
  type WalletBalances,
} from './economy.interface.js';
import {
  creditWallet,
  debitCoins,
  insertLedgerRow,
  insertWallet,
  ledgerKeyExists,
  lockWallet,
  queryLeaderboard,
  resetDueBatch,
  resetWalletPoints,
  selectSkippedResetWalletIds,
  selectWalletBalances,
  type LockedWallet,
} from './economy.repository.js';

export {
  InvalidEconomyAmount,
  type PointsChangedEvent,
  type PointsChangedHandler,
};

/**
 * Returns the fixed Points and Coins amounts for a Task completion award (BR-014).
 * Values come from DOMAIN_CONFIG named constants, never from the client.
 */
export function taskAwardFor(priority: 'HIGH' | 'MEDIUM' | 'LOW'): { points: number; coins: number } {
  return {
    points: DOMAIN_CONFIG.TASK_POINTS,
    coins: DOMAIN_CONFIG.TASK_COINS_BY_PRIORITY[priority],
  };
}

/** First day of the UTC League Month of the given instant, as YYYY-MM-DD (PRD BR-007, ADR-003). */
function utcMonthStart(instant: Date): string {
  return `${instant.toISOString().slice(0, 7)}-01`;
}

function assertWholeNumber(value: number, name: string, min: number): void {
  if (!Number.isInteger(value) || value < min) {
    throw new InvalidEconomyAmount(`${name} must be a whole number of at least ${min}`);
  }
}

function assertKey(key: string): void {
  if (typeof key !== 'string' || key.trim() === '') {
    throw new InvalidEconomyAmount('key must be a non-empty string');
  }
}

function notImplemented(method: string, slice: string): DomainError {
  return new DomainError(
    'NOT_IMPLEMENTED',
    `EconomyService.${method} is not implemented yet (${slice})`,
    501,
  );
}

/**
 * Real PostgreSQL EconomyService (ADR-002). S4 delivers createWallet, getBalances, award,
 * spendCoins and isProcessed, with the guarded stale-wallet reset inside award. It is the
 * only code that changes balances or inserts ledger rows (AGENTS.md §5), and it calls no
 * other service. Caller-orchestrated writes take the caller's tx; resetDue owns its batch
 * transactions because it is the scheduler's public economy operation.
 */
export class PgEconomyService implements EconomyService {
  private readonly pool: Pool;
  private readonly clock: Clock;
  private readonly onPointsChanged: PointsChangedHandler;

  /**
   * @param pool             PostgreSQL connection pool used for read-only queries (getBalances, getLeaderboard).
   * @param clock            Injected clock (defaults to SystemClock). Use FixedClock in tests.
   * @param onPointsChanged  Called via tx.afterCommit after every successful award or escrow
   *                         that changes total_points (ADR-001, ADR-004). Defaults to a no-op
   *                         so callers that do not need the event need not pass one.
   */
  constructor(
    pool: Pool,
    clock: Clock = new SystemClock(),
    onPointsChanged: PointsChangedHandler = () => undefined,
  ) {
    this.pool = pool;
    this.clock = clock;
    this.onPointsChanged = onPointsChanged;
  }

  /** Idempotent on userId. last_reset_month starts at the current UTC month so a new wallet is not reset twice. */
  async createWallet(tx: Tx, userId: string): Promise<void> {
    await insertWallet(tx, userId, utcMonthStart(this.clock.now()));
  }

  /** Read-only lookup of a Student's wallet balances. Changes nothing; throws WalletNotFound if absent. */
  async getBalances(userId: string): Promise<WalletBalances> {
    const balances = await selectWalletBalances(this.pool, userId);
    if (!balances) {
      throw new WalletNotFound(userId);
    }
    return balances;
  }

  async award(tx: Tx, input: AwardInput): Promise<AppliedResult> {
    assertKey(input.key);
    assertWholeNumber(input.points, 'points', 0);
    assertWholeNumber(input.coins, 'coins', 0);

    // A repeated key changes nothing at all, not even a due reset.
    if (await ledgerKeyExists(tx, input.key)) {
      return { applied: false };
    }

    const now = this.clock.now();
    const { resetClearedPoints } = await this.lockAndResetIfStale(tx, input.userId, now);

    const inserted = await insertLedgerRow(tx, {
      userId: input.userId,
      kind: 'AWARD',
      pointsDelta: input.points,
      reservedDelta: 0,
      coinsDelta: input.coins,
      key: input.key,
      refType: input.refType ?? null,
      refId: input.refId ?? null,
      createdAt: now,
    });
    if (!inserted) {
      return { applied: false };
    }

    await creditWallet(tx, input.userId, input.points, input.coins);

    // Publish PointsChanged only after COMMIT and only when total_points changed (ADR-001, ADR-004).
    // The callback is discarded by the transaction helper if the transaction rolls back.
    if (input.points > 0 || resetClearedPoints > 0) {
      const userId = input.userId;
      const handler = this.onPointsChanged;
      tx.afterCommit(() => handler({ userId }));
    }

    return { applied: true };
  }

  async spendCoins(tx: Tx, input: SpendCoinsInput): Promise<AppliedResult> {
    assertKey(input.key);
    assertWholeNumber(input.coins, 'coins', 1);

    const wallet = await lockWallet(tx, input.userId, utcMonthStart(this.clock.now()));
    if (!wallet) {
      throw new WalletNotFound(input.userId);
    }

    // A repeated request returns the same result and charges nothing, even if Coins are short now.
    if (await ledgerKeyExists(tx, input.key)) {
      return { applied: false };
    }

    // Checked under the wallet lock and before any ledger row is written, so a caller that
    // catches this error cannot leave a ledger row without a matching deduction.
    if (wallet.coinsBalance < input.coins) {
      throw new InsufficientCoins();
    }

    const inserted = await insertLedgerRow(tx, {
      userId: input.userId,
      kind: 'REDEEM',
      pointsDelta: 0,
      reservedDelta: 0,
      coinsDelta: -input.coins,
      key: input.key,
      refType: input.refType,
      refId: input.refId,
      createdAt: this.clock.now(),
    });
    if (!inserted) {
      return { applied: false };
    }

    if (!(await debitCoins(tx, input.userId, input.coins))) {
      throw new InsufficientCoins();
    }
    return { applied: true };
  }

  async isProcessed(tx: Tx, key: string): Promise<boolean> {
    assertKey(key);
    return ledgerKeyExists(tx, key);
  }

  // Not part of S4. Escrow and settlement arrive with the Economy side of S14a/S14b,
  // and earnedPoints with S14b.
  async escrow(_tx: Tx, _challenge: ChallengeEscrowInput): Promise<void> {
    throw notImplemented('escrow', 'S14a');
  }

  async settleEscrow(
    _tx: Tx,
    _challenge: ChallengeEscrowInput,
    _outcome: ChallengeSettlementOutcome,
  ): Promise<void> {
    throw notImplemented('settleEscrow', 'S14b');
  }

  async earnedPoints(_tx: Tx, _userId: string, _from: Date, _to: Date): Promise<number> {
    throw notImplemented('earnedPoints', 'S14b');
  }

  async resetDue(): Promise<ResetDueResult> {
    const now = this.clock.now();
    const monthStart = utcMonthStart(now);

    while (true) {
      const batch = await withTransaction(this.pool, async (tx) => {
        const wallets = await resetDueBatch(
          tx,
          monthStart,
          DOMAIN_CONFIG.ECONOMY_RESET_BATCH_SIZE,
          now,
        );
        for (const wallet of wallets) {
          if (wallet.oldPoints > 0) {
            const userId = wallet.userId;
            const handler = this.onPointsChanged;
            tx.afterCommit(() => handler({ userId }));
          }
        }
        return wallets;
      });

      if (batch.length === 0) {
        break;
      }
    }

    return {
      skippedUserIds: await selectSkippedResetWalletIds(this.pool, monthStart),
    };
  }

  /** Ranks once for every connected viewer and builds DTO-only snapshots in the service layer. */
  async getLeaderboard(connectedUserIds: string[]): Promise<LeaderboardSnapshots> {
    const viewerIds = [...new Set(connectedUserIds)];
    if (viewerIds.length === 0) {
      return {};
    }

    const queryRows = await queryLeaderboard(this.pool, viewerIds);
    const topRows = queryRows
      .filter((row) => row.isTopRow)
      .map(({ rank, displayName, totalPoints }) => ({ rank, displayName, totalPoints }));
    const snapshots: LeaderboardSnapshots = {};

    for (const viewerId of viewerIds) {
      const ownRow = queryRows.find((row) => row.userId === viewerId);
      snapshots[viewerId] =
        ownRow && !ownRow.isTopRow
          ? [
              ...topRows,
              {
                rank: ownRow.rank,
                displayName: ownRow.displayName,
                totalPoints: ownRow.totalPoints,
              },
            ]
          : [...topRows];
    }

    return snapshots;
  }

  /**
   * Locks the wallet and, when its last reset is before the current UTC month and it holds no
   * staked Points, applies the single-wallet reset first (ADR-002 "Reset guard inside awards",
   * ADR-003). A wallet that still holds staked Points is left for the scheduler.
   */
  private async lockAndResetIfStale(
    tx: Tx,
    userId: string,
    now: Date,
  ): Promise<{ wallet: LockedWallet; resetClearedPoints: number }> {
    const monthStart = utcMonthStart(now);
    const wallet = await lockWallet(tx, userId, monthStart);
    if (!wallet) {
      throw new WalletNotFound(userId);
    }
    let resetClearedPoints = 0;
    if (wallet.isStale && wallet.reservedPoints === 0) {
      await resetWalletPoints(tx, userId, monthStart, wallet.pointsBalance, now);
      resetClearedPoints = wallet.pointsBalance;
    }
    return { wallet, resetClearedPoints };
  }
}