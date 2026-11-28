import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';
import type { Pool } from 'pg';
import { withTransaction } from '../src/data-access/tx.js';
import { PgEconomyService, type PointsChangedHandler } from '../src/economy/index.js';
import { LeaderboardBroadcaster } from '../src/presentation/sse/leaderboard-broadcaster.js';
import {
  createSchedulerTick,
  startSchedulerWorker,
} from '../src/presentation/workers/scheduler.worker.js';
import { createReminderService, FakeEmailService } from '../src/reminder/index.js';
import { FixedClock } from '../src/shared/clock.js';
import { DOMAIN_CONFIG } from '../src/shared/config.js';
import {
  cleanTestTables,
  createTestPool,
  ensureTestMigrationsApplied,
} from './setup/test-db.js';

describe('S12 UTC scheduler and monthly reset (FR-009, BR-007, AC-009, ADR-003)', () => {
  let pool: Pool;
  let clock: FixedClock;
  let service: PgEconomyService;
  let counter = 0;

  beforeAll(async () => {
    pool = createTestPool();
    await ensureTestMigrationsApplied(pool);
  });

  beforeEach(async () => {
    await cleanTestTables(pool);
    clock = new FixedClock('2026-11-25T10:00:00.000Z');
    service = new PgEconomyService(pool, clock);
  });

  afterAll(async () => {
    if (pool) {
      await pool.end();
    }
  });

  async function newStudent(targetService: PgEconomyService = service): Promise<string> {
    counter += 1;
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO user_profiles (auth_subject) VALUES ($1) RETURNING id`,
      [`s12-${counter}`],
    );
    const userId = rows[0]!.id;
    await withTransaction(pool, (tx) => targetService.createWallet(tx, userId));
    return userId;
  }

  async function award(userId: string, points: number, coins = 0): Promise<void> {
    await withTransaction(pool, (tx) =>
      service.award(tx, {
        userId,
        key: `s12-award:${userId}`,
        points,
        coins,
      }),
    );
  }

  async function stale(userId: string, month = '2026-10-01'): Promise<void> {
    await pool.query(`UPDATE wallets SET last_reset_month = $2::date WHERE user_id = $1`, [
      userId,
      month,
    ]);
  }

  async function readWallet(userId: string): Promise<{
    points_balance: number;
    reserved_points: number;
    coins_balance: number;
    last_reset_month: string;
  }> {
    const { rows } = await pool.query<{
      points_balance: number;
      reserved_points: number;
      coins_balance: number;
      last_reset_month: string;
    }>(
      `SELECT points_balance, reserved_points, coins_balance,
              last_reset_month::text AS last_reset_month
       FROM wallets WHERE user_id = $1`,
      [userId],
    );
    return rows[0]!;
  }

  async function expectReconciled(userId: string): Promise<void> {
    const { rows } = await pool.query<{ points: number; reserved: number; coins: number }>(
      `SELECT COALESCE(SUM(points_delta), 0)::int AS points,
              COALESCE(SUM(reserved_delta), 0)::int AS reserved,
              COALESCE(SUM(coins_delta), 0)::int AS coins
       FROM economy_transactions WHERE user_id = $1`,
      [userId],
    );
    const wallet = await readWallet(userId);
    expect({
      points: wallet.points_balance,
      reserved: wallet.reserved_points,
      coins: wallet.coins_balance,
    }).toEqual(rows[0]);
  }

  it('resets each wallet once per UTC month, preserves Coins, and reconciles the negative ledger delta', async () => {
    const userId = await newStudent();
    await award(userId, 25, 73);
    await stale(userId);

    expect(await service.resetDue()).toEqual({ skippedUserIds: [] });
    const afterFirstReset = await readWallet(userId);
    const second = await service.resetDue();
    const third = await service.resetDue();
    const { rows: resetRows } = await pool.query<{
      points_delta: number;
      award_key: string;
    }>(
      `SELECT points_delta, award_key
       FROM economy_transactions
       WHERE user_id = $1 AND kind = 'MONTHLY_RESET'`,
      [userId],
    );

    expect(second).toEqual({ skippedUserIds: [] });
    expect(third).toEqual({ skippedUserIds: [] });
    expect(afterFirstReset).toEqual({
      points_balance: 0,
      reserved_points: 0,
      coins_balance: 73,
      last_reset_month: '2026-11-01',
    });
    expect(await readWallet(userId)).toEqual(afterFirstReset);
    expect(resetRows).toEqual([
      { points_delta: -25, award_key: `reset:${userId}:2026-11-01` },
    ]);
    await expectReconciled(userId);
  });

  it('does not reset before the UTC month boundary, then resets at 00:00:00 UTC', async () => {
    const userId = await newStudent();
    await award(userId, 12, 8);
    await stale(userId, '2026-11-01');
    clock.set('2026-11-30T23:59:59.000Z');

    await service.resetDue();
    expect(await readWallet(userId)).toMatchObject({
      points_balance: 12,
      last_reset_month: '2026-11-01',
    });

    clock.set('2026-12-01T00:00:00.000Z');
    await service.resetDue();
    expect(await readWallet(userId)).toMatchObject({
      points_balance: 0,
      coins_balance: 8,
      last_reset_month: '2026-12-01',
    });
  });

  it('does not reset wallets created on the last day or first day of their current month', async () => {
    clock.set('2026-11-30T23:59:59.000Z');
    const lastDayUser = await newStudent();
    expect((await readWallet(lastDayUser)).last_reset_month).toBe('2026-11-01');
    expect(await service.resetDue()).toEqual({ skippedUserIds: [] });
    const { rows: beforeBoundary } = await pool.query<{ count: string }>(
      `SELECT COUNT(*) AS count
       FROM economy_transactions WHERE kind = 'MONTHLY_RESET'`,
    );
    expect(beforeBoundary[0]?.count).toBe('0');

    clock.set('2026-12-01T00:00:00.000Z');
    const firstDayUser = await newStudent();
    expect((await readWallet(firstDayUser)).last_reset_month).toBe('2026-12-01');
    expect(await service.resetDue()).toEqual({ skippedUserIds: [] });
    const { rows: afterBoundary } = await pool.query<{ count: string }>(
      `SELECT COUNT(*) AS count
       FROM economy_transactions WHERE kind = 'MONTHLY_RESET'`,
    );
    expect(afterBoundary[0]?.count).toBe('1');
    expect((await readWallet(firstDayUser)).last_reset_month).toBe('2026-12-01');
  });

  it('returns staked wallets, alerts after the first UTC hour, and resets after settlement releases the stake', async () => {
    const userId = await newStudent();
    await award(userId, 25, 17);
    await pool.query(
      `UPDATE wallets SET points_balance = 20, reserved_points = 5,
                          last_reset_month = '2026-11-01'
       WHERE user_id = $1`,
      [userId],
    );
    await pool.query(
      `INSERT INTO economy_transactions
         (user_id, kind, points_delta, reserved_delta, created_at)
       VALUES ($1, 'ESCROW_HOLD', -5, 5, $2)`,
      [userId, clock.now()],
    );
    clock.set('2026-12-01T00:00:00.000Z');

    const reminderService = createReminderService({
      pool,
      emailService: new FakeEmailService(),
      clock,
    });
    let releaseStake = false;
    const runSettlement = async (): Promise<void> => {
      if (!releaseStake) {
        return;
      }
      await withTransaction(pool, async (tx) => {
        await tx.query(
          `UPDATE wallets SET points_balance = points_balance + 5,
                              reserved_points = reserved_points - 5
           WHERE user_id = $1 AND reserved_points = 5`,
          [userId],
        );
        await tx.query(
          `INSERT INTO economy_transactions
             (user_id, kind, points_delta, reserved_delta, created_at)
           VALUES ($1, 'ESCROW_REFUND', 5, -5, $2)`,
          [userId, clock.now()],
        );
      });
    };
    const callOrder: string[] = [];
    vi.spyOn(service, 'resetDue').mockImplementation(async () => {
      callOrder.push('resetDue');
      return PgEconomyService.prototype.resetDue.call(service);
    });
    const runTick = createSchedulerTick({
      economyService: service,
      reminderService,
      clock,
      settleDue: async () => {
        callOrder.push('settleDue');
        await runSettlement();
      },
      finalizeTimedOut: async () => {
        callOrder.push('finalizeTimedOut');
      },
    });

    await runTick();
    expect(await readWallet(userId)).toMatchObject({ reserved_points: 5, points_balance: 20 });
    expect(await reminderService.listAlerts()).toEqual([]);

    clock.advanceMinutes(DOMAIN_CONFIG.ECONOMY_RESET_ALERT_DELAY_MINUTES);
    await runTick();
    expect(await reminderService.listAlerts()).toHaveLength(1);
    await runTick();
    expect(await reminderService.listAlerts()).toHaveLength(1);
    expect((await service.resetDue()).skippedUserIds).toEqual([userId]);

    releaseStake = true;
    callOrder.length = 0;
    await runTick();
    expect(callOrder).toEqual(['settleDue', 'resetDue', 'finalizeTimedOut']);
    expect(await readWallet(userId)).toMatchObject({
      points_balance: 0,
      reserved_points: 0,
      coins_balance: 17,
      last_reset_month: '2026-12-01',
    });
    await expectReconciled(userId);
  });

  it('alerts every wallet still skipped after one UTC hour without repeating alerts each tick', async () => {
    clock.set('2026-12-01T00:00:00.000Z');
    const recordAlert = vi.fn(async (kind: string, detail: Record<string, unknown>) => ({
      id: 'alert-id',
      kind,
      detail: JSON.stringify(detail),
      createdAt: clock.now().toISOString(),
    }));
    const runTick = createSchedulerTick({
      economyService: {
        resetDue: async () => ({ skippedUserIds: ['wallet-a', 'wallet-b'] }),
      },
      reminderService: { recordAlert },
      clock,
    });

    await runTick();
    expect(recordAlert).not.toHaveBeenCalled();

    clock.advanceMinutes(DOMAIN_CONFIG.ECONOMY_RESET_ALERT_DELAY_MINUTES);
    await runTick();
    await runTick();

    expect(recordAlert).toHaveBeenCalledTimes(2);
    expect(recordAlert).toHaveBeenNthCalledWith(1, 'SCHEDULER_WALLET_SKIPPED', {
      userId: 'wallet-a',
      monthStart: '2026-12-01',
    });
    expect(recordAlert).toHaveBeenNthCalledWith(2, 'SCHEDULER_WALLET_SKIPPED', {
      userId: 'wallet-b',
      monthStart: '2026-12-01',
    });
  });

  it('publishes reset PointsChanged events after commit and only for balances that changed', async () => {
    const events: string[] = [];
    let observeReset = false;
    const handler: PointsChangedHandler = async ({ userId }) => {
      if (!observeReset) {
        return;
      }
      const wallet = await readWallet(userId);
      expect(wallet.points_balance).toBe(0);
      expect(wallet.last_reset_month).toBe('2026-11-01');
      events.push(userId);
    };
    service = new PgEconomyService(pool, clock, handler);

    const pointsUser = await newStudent();
    const zeroPointsUser = await newStudent();
    await award(pointsUser, 8);
    await stale(pointsUser);
    await stale(zeroPointsUser);
    events.length = 0;
    observeReset = true;

    await service.resetDue();

    expect(events).toEqual([pointsUser]);
    await expectReconciled(pointsUser);
    await expectReconciled(zeroPointsUser);
  });

  it('coalesces multiple committed reset events into one leaderboard query for the batch', async () => {
    const firstUser = await newStudent();
    const secondUser = await newStudent();
    await award(firstUser, 8);
    await award(secondUser, 13);
    await stale(firstUser);
    await stale(secondUser);

    const queryService = new PgEconomyService(pool, clock);
    const broadcaster = new LeaderboardBroadcaster(
      (userIds) => queryService.getLeaderboard(userIds),
      clock,
    );
    const response = {
      destroyed: false,
      writableEnded: false,
      write: vi.fn(),
      end: vi.fn(),
    } as unknown as Response;
    broadcaster.addClient({ userId: firstUser, res: response });

    try {
      await new Promise((resolve) =>
        setTimeout(resolve, DOMAIN_CONFIG.LEADERBOARD_TICK_MS + 50),
      );
      const beforeResetQueries = broadcaster.rankingQueryCount;
      const resetService = new PgEconomyService(pool, clock, () =>
        broadcaster.markDirty(clock.now()),
      );

      await resetService.resetDue();
      await new Promise((resolve) =>
        setTimeout(resolve, DOMAIN_CONFIG.LEADERBOARD_TICK_MS + 50),
      );

      expect(broadcaster.rankingQueryCount - beforeResetQueries).toBe(1);
    } finally {
      broadcaster.shutdown();
    }
  });

  it('catches up on startup and resets every wallet across multiple configured batches', async () => {
    const batchSize = DOMAIN_CONFIG.ECONOMY_RESET_BATCH_SIZE;
    await pool.query(
      `WITH profiles AS (
         INSERT INTO user_profiles (auth_subject)
        SELECT 's12-batch-' || n FROM generate_series(1, $1) AS gs(n)
         RETURNING id
       ),
       wallet_rows AS (
         INSERT INTO wallets (user_id, points_balance, coins_balance, last_reset_month)
         SELECT id, 1, 2, '2026-10-01' FROM profiles
         RETURNING user_id
       )
       INSERT INTO economy_transactions
         (user_id, kind, points_delta, coins_delta, award_key, created_at)
       SELECT user_id, 'AWARD', 1, 2, 's12-batch-award:' || user_id, $2
       FROM wallet_rows`,
      [batchSize + 1, clock.now()],
    );

    let completeStartupTick!: () => void;
    const startupTick = new Promise<void>((resolve) => {
      completeStartupTick = resolve;
    });
    const worker = startSchedulerWorker(
      {
        economyService: service,
        reminderService: createReminderService({
          pool,
          emailService: new FakeEmailService(),
          clock,
        }),
        clock,
        finalizeTimedOut: async () => completeStartupTick(),
      },
      60_000,
    );
    try {
      await startupTick;
    } finally {
      worker.stop();
    }

    const { rows } = await pool.query<{
      wallets_reset: string;
      reset_rows: string;
      coins_total: string;
    }>(
      `SELECT COUNT(*) FILTER (WHERE last_reset_month = '2026-11-01') AS wallets_reset,
              (SELECT COUNT(*) FROM economy_transactions WHERE kind = 'MONTHLY_RESET') AS reset_rows,
              SUM(coins_balance)::text AS coins_total
       FROM wallets`,
    );
    expect(rows[0]).toEqual({
      wallets_reset: String(batchSize + 1),
      reset_rows: String(batchSize + 1),
      coins_total: String((batchSize + 1) * 2),
    });
  });

  it('isolates failed scheduler steps and does not overlap interval ticks', async () => {
    const calls: string[] = [];
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const runTick = createSchedulerTick({
      economyService: {
        resetDue: async () => {
          calls.push('resetDue');
          return { skippedUserIds: [] };
        },
      },
      reminderService: { recordAlert: async () => { throw new Error('unused'); } },
      clock,
      settleDue: async () => {
        calls.push('settleDue');
        throw new Error('sensitive@example.com token=not-for-logs');
      },
      finalizeTimedOut: async () => {
        calls.push('finalizeTimedOut');
        throw new Error('step failed');
      },
    });

    try {
      await runTick();
      expect(calls).toEqual(['settleDue', 'resetDue', 'finalizeTimedOut']);
      expect(errorSpy).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('sensitive@example.com');
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('not-for-logs');
    } finally {
      errorSpy.mockRestore();
    }

    let resolveBlockedStep!: () => void;
    const blockedStep = new Promise<void>((resolve) => {
      resolveBlockedStep = resolve;
    });
    let activeResets = 0;
    let maxActiveResets = 0;
    let resetCalls = 0;
    const worker = startSchedulerWorker(
      {
        economyService: {
          resetDue: async () => {
            resetCalls += 1;
            activeResets += 1;
            maxActiveResets = Math.max(maxActiveResets, activeResets);
            await blockedStep;
            activeResets -= 1;
            return { skippedUserIds: [] };
          },
        },
        reminderService: { recordAlert: async () => { throw new Error('unused'); } },
        clock,
      },
      1,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    worker.stop();
    resolveBlockedStep();

    expect(resetCalls).toBe(1);
    expect(maxActiveResets).toBe(1);
  });
});
