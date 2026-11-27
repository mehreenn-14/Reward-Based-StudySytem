import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { withTransaction } from '../src/data-access/tx.js';
import {
  InsufficientCoins,
  InvalidEconomyAmount,
  PgEconomyService,
  taskAwardFor,
  WalletNotFound,
  type EconomyService,
  type PointsChangedHandler,
} from '../src/economy/index.js';
import { FixedClock } from '../src/shared/clock.js';
import { DOMAIN_CONFIG } from '../src/shared/config.js';
import { createTestPool, ensureTestMigrationsApplied } from './setup/test-db.js';

const UNKNOWN_USER = '00000000-0000-0000-0000-000000000001';

interface WalletRow {
  pointsBalance: number;
  reservedPoints: number;
  coinsBalance: number;
  lastResetMonth: string;
}

interface LedgerRow {
  kind: string;
  points_delta: number;
  reserved_delta: number;
  coins_delta: number;
  award_key: string | null;
  ref_type: string | null;
  ref_id: string | null;
  created_at: Date;
}

describe('PgEconomyService (S4: ADR-002, ADR-003; FR-006, BR-013, BR-014, AC-006)', () => {
  let pool: Pool;
  let clock: FixedClock;
  let service: PgEconomyService;
  let counter = 0;

  beforeAll(async () => {
    pool = createTestPool();
    await ensureTestMigrationsApplied(pool);
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE economy_transactions, wallets, user_profiles CASCADE');
    clock = new FixedClock('2026-11-25T10:00:00Z');
    service = new PgEconomyService(pool, clock);
  });

  afterAll(async () => {
    if (pool) {
      await pool.end();
    }
  });

  // ---- helpers (test fixtures only) ----

  async function newStudent(): Promise<string> {
    counter += 1;
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO user_profiles (auth_subject, email) VALUES ($1, $2) RETURNING id`,
      [`sub-${counter}`, `s${counter}@example.com`],
    );
    const userId = rows[0]!.id;
    await withTransaction(pool, (tx) => service.createWallet(tx, userId));
    return userId;
  }

  async function wallet(userId: string): Promise<WalletRow> {
    const { rows } = await pool.query<{
      points_balance: number;
      reserved_points: number;
      coins_balance: number;
      last_reset_month: string;
    }>(
      `SELECT points_balance, reserved_points, coins_balance, last_reset_month::text AS last_reset_month
       FROM wallets WHERE user_id = $1`,
      [userId],
    );
    const r = rows[0]!;
    return {
      pointsBalance: r.points_balance,
      reservedPoints: r.reserved_points,
      coinsBalance: r.coins_balance,
      lastResetMonth: r.last_reset_month,
    };
  }

  async function ledger(userId: string): Promise<LedgerRow[]> {
    const { rows } = await pool.query<LedgerRow>(
      `SELECT kind, points_delta, reserved_delta, coins_delta, award_key, ref_type, ref_id, created_at
       FROM economy_transactions WHERE user_id = $1 ORDER BY created_at, id`,
      [userId],
    );
    return rows;
  }

  /** Reconciliation invariant (ADR-002): every wallet column equals the sum of its ledger deltas. */
  async function expectReconciled(userId: string): Promise<void> {
    const { rows } = await pool.query<{ p: number; r: number; c: number }>(
      `SELECT COALESCE(SUM(points_delta), 0)::int AS p,
              COALESCE(SUM(reserved_delta), 0)::int AS r,
              COALESCE(SUM(coins_delta), 0)::int AS c
       FROM economy_transactions WHERE user_id = $1`,
      [userId],
    );
    const w = await wallet(userId);
    expect({ p: w.pointsBalance, r: w.reservedPoints, c: w.coinsBalance }).toEqual(rows[0]);
  }

  const run = <T>(fn: Parameters<typeof withTransaction<T>>[1]) => withTransaction(pool, fn);

  // ---- contract ----

  it('satisfies the EconomyService contract from S0 (compile-time) and leaves later-slice methods unimplemented', async () => {
    const asContract: EconomyService = service;
    await expect(asContract.resetDue()).rejects.toMatchObject({ code: 'NOT_IMPLEMENTED' });
  });

  // ---- createWallet ----

  describe('createWallet', () => {
    it('creates a zero wallet in the current UTC month and is idempotent without touching balances', async () => {
      const userId = await newStudent();
      expect(await wallet(userId)).toEqual({
        pointsBalance: 0,
        reservedPoints: 0,
        coinsBalance: 0,
        lastResetMonth: '2026-11-01',
      });

      await run((tx) => service.award(tx, { userId, key: 'task:a:1', points: 5, coins: 30 }));
      await run((tx) => service.createWallet(tx, userId));
      await run((tx) => service.createWallet(tx, userId));

      expect(await wallet(userId)).toEqual({
        pointsBalance: 5,
        reservedPoints: 0,
        coinsBalance: 30,
        lastResetMonth: '2026-11-01',
      });
    });

    it('uses the injected clock, not the system clock, for last_reset_month', async () => {
      clock.set('2027-02-14T12:00:00Z');
      const userId = await newStudent();
      expect((await wallet(userId)).lastResetMonth).toBe('2027-02-01');
    });
  });

  // ---- award amounts (AC-006) ----

  describe('award: Task amounts come from configuration (BR-014)', () => {
    it.each([
      ['HIGH', 30],
      ['MEDIUM', 20],
      ['LOW', 10],
    ] as const)('%s priority gives 5 Points and %i Coins exactly once', async (priority, coins) => {
      expect(DOMAIN_CONFIG.TASK_COINS_BY_PRIORITY[priority]).toBe(coins);
      expect(DOMAIN_CONFIG.TASK_POINTS).toBe(5);

      const userId = await newStudent();
      const input = {
        userId,
        key: `task:${userId}:t-${priority}`,
        points: DOMAIN_CONFIG.TASK_POINTS,
        coins: DOMAIN_CONFIG.TASK_COINS_BY_PRIORITY[priority],
        refType: 'TASK',
        refId: `t-${priority}`,
      };

      expect(await run((tx) => service.award(tx, input))).toEqual({ applied: true });
      expect(await wallet(userId)).toMatchObject({ pointsBalance: 5, coinsBalance: coins });

      const rows = await ledger(userId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        kind: 'AWARD',
        points_delta: 5,
        reserved_delta: 0,
        coins_delta: coins,
        award_key: input.key,
        ref_type: 'TASK',
        ref_id: `t-${priority}`,
      });
      // created_at comes from the injected clock
      expect(rows[0]!.created_at.toISOString()).toBe('2026-11-25T10:00:00.000Z');
      await expectReconciled(userId);
    });
  });

  // ---- repeated requests ----

  describe('repeated request', () => {
    it('returns applied:false and changes nothing, in the same and in a later transaction', async () => {
      const userId = await newStudent();
      const input = { userId, key: `task:${userId}:t1`, points: 5, coins: 30 };

      expect(await run((tx) => service.award(tx, input))).toEqual({ applied: true });
      const before = await wallet(userId);
      const ledgerBefore = await ledger(userId);

      const sameTx = await run(async (tx) => [
        await service.award(tx, input),
        await service.award(tx, input),
      ]);
      expect(sameTx).toEqual([{ applied: false }, { applied: false }]);
      expect(await run((tx) => service.award(tx, input))).toEqual({ applied: false });

      expect(await wallet(userId)).toEqual(before);
      expect(await ledger(userId)).toEqual(ledgerBefore);
      await expectReconciled(userId);
    });

    it('credits once when the same key arrives from two simultaneous transactions', async () => {
      const userId = await newStudent();
      const input = { userId, key: `task:${userId}:race`, points: 5, coins: 30 };

      const results = await Promise.all([
        run((tx) => service.award(tx, input)),
        run((tx) => service.award(tx, input)),
      ]);

      expect(results.filter((r) => r.applied)).toHaveLength(1);
      expect(await wallet(userId)).toMatchObject({ pointsBalance: 5, coinsBalance: 30 });
      expect(await ledger(userId)).toHaveLength(1);
      await expectReconciled(userId);
    });

    it('does not even apply a due reset when the award is a repeat', async () => {
      clock.set('2026-10-31T12:00:00Z');
      const userId = await newStudent();
      const input = { userId, key: `task:${userId}:oct`, points: 5, coins: 30 };
      await run((tx) => service.award(tx, input));

      clock.set('2026-11-01T00:00:10Z');
      expect(await run((tx) => service.award(tx, input))).toEqual({ applied: false });

      expect(await wallet(userId)).toMatchObject({ pointsBalance: 5, lastResetMonth: '2026-10-01' });
      expect((await ledger(userId)).map((r) => r.kind)).toEqual(['AWARD']);
    });
  });

  // ---- isProcessed ----

  describe('isProcessed', () => {
    it('is false before and true after an award key or a purchase key', async () => {
      const userId = await newStudent();
      const awardKey = `task:${userId}:t1`;
      const purchaseKey = `purchase:${userId}:req-1`;

      expect(await run((tx) => service.isProcessed(tx, awardKey))).toBe(false);
      expect(await run((tx) => service.isProcessed(tx, purchaseKey))).toBe(false);

      await run((tx) => service.award(tx, { userId, key: awardKey, points: 5, coins: 30 }));
      await run((tx) =>
        service.spendCoins(tx, {
          userId,
          key: purchaseKey,
          coins: 10,
          refType: 'REWARD',
          refId: 'r1',
        }),
      );

      expect(await run((tx) => service.isProcessed(tx, awardKey))).toBe(true);
      expect(await run((tx) => service.isProcessed(tx, purchaseKey))).toBe(true);
    });

    it('is false for a key whose transaction rolled back', async () => {
      const userId = await newStudent();
      const key = `task:${userId}:rolled-back`;
      await expect(
        run(async (tx) => {
          await service.award(tx, { userId, key, points: 5, coins: 30 });
          throw new Error('orchestrator fails after the award');
        }),
      ).rejects.toThrow('orchestrator fails');

      expect(await run((tx) => service.isProcessed(tx, key))).toBe(false);
      expect(await wallet(userId)).toMatchObject({ pointsBalance: 0, coinsBalance: 0 });
      expect(await ledger(userId)).toEqual([]);
    });
  });

  // ---- PointsChanged event (ADR-001, ADR-004) ----

  describe('PointsChanged event (ADR-001, ADR-004)', () => {
    it('publishes PointsChanged exactly once per committed award, via tx.afterCommit', async () => {
      const handler = vi.fn<PointsChangedHandler>();
      const svc = new PgEconomyService(pool, clock, handler);
      const userId = await newStudent();

      await withTransaction(pool, (tx) =>
        svc.award(tx, { userId, key: `task:${userId}:evt1`, points: 5, coins: 10 }),
      );

      expect(handler).toHaveBeenCalledTimes(1);
      expect(handler).toHaveBeenCalledWith({ userId });
    });

    it('publishes PointsChanged once for each committed award in separate transactions', async () => {
      const handler = vi.fn<PointsChangedHandler>();
      const svc = new PgEconomyService(pool, clock, handler);
      const userId = await newStudent();

      await withTransaction(pool, (tx) =>
        svc.award(tx, { userId, key: `task:${userId}:evtA`, points: 5, coins: 10 }),
      );
      await withTransaction(pool, (tx) =>
        svc.award(tx, { userId, key: `task:${userId}:evtB`, points: 5, coins: 10 }),
      );

      expect(handler).toHaveBeenCalledTimes(2);
    });

    it('does NOT publish PointsChanged when the transaction rolls back (ADR-001)', async () => {
      const handler = vi.fn<PointsChangedHandler>();
      const svc = new PgEconomyService(pool, clock, handler);
      const userId = await newStudent();

      await expect(
        withTransaction(pool, async (tx) => {
          await svc.award(tx, { userId, key: `task:${userId}:rollback`, points: 5, coins: 10 });
          throw new Error('orchestrator boom');
        }),
      ).rejects.toThrow('orchestrator boom');

      expect(handler).not.toHaveBeenCalled();
      // Confirm no changes were committed either
      expect(await wallet(userId)).toMatchObject({ pointsBalance: 0, coinsBalance: 0 });
    });

    it('does NOT publish PointsChanged for a duplicate award key', async () => {
      const handler = vi.fn<PointsChangedHandler>();
      const svc = new PgEconomyService(pool, clock, handler);
      const userId = await newStudent();
      const input = { userId, key: `task:${userId}:dup`, points: 5, coins: 10 };

      await withTransaction(pool, (tx) => svc.award(tx, input));
      handler.mockClear();

      const result = await withTransaction(pool, (tx) => svc.award(tx, input));
      expect(result).toEqual({ applied: false });
      expect(handler).not.toHaveBeenCalled();
    });
  });

  // ---- taskAwardFor helper (BR-014, F) ----

  describe('taskAwardFor helper (BR-014)', () => {
    it.each([
      ['HIGH', 5, 30],
      ['MEDIUM', 5, 20],
      ['LOW', 5, 10],
    ] as const)('%s returns {points: %i, coins: %i} from DOMAIN_CONFIG constants', (priority, points, coins) => {
      expect(taskAwardFor(priority)).toEqual({ points, coins });
    });
  });

  // ---- guarded stale-wallet reset inside award ----

  describe('guarded reset inside award (ADR-002, ADR-003)', () => {
    it('resets a stale wallet before the award so the new Points are kept and the old ones are wiped', async () => {
      clock.set('2026-10-31T23:00:00Z');
      const userId = await newStudent();
      await run((tx) => service.award(tx, { userId, key: 'task:oct', points: 5, coins: 30 }));
      await run((tx) => service.award(tx, { userId, key: 'task:oct2', points: 5, coins: 20 }));
      expect(await wallet(userId)).toMatchObject({ pointsBalance: 10, coinsBalance: 50 });

      clock.set('2026-11-01T00:00:10Z');
      expect(
        await run((tx) => service.award(tx, { userId, key: 'task:nov', points: 5, coins: 10 })),
      ).toEqual({ applied: true });

      expect(await wallet(userId)).toEqual({
        pointsBalance: 5,
        reservedPoints: 0,
        coinsBalance: 60, // Coins survive the reset
        lastResetMonth: '2026-11-01',
      });

      const rows = await ledger(userId);
      const reset = rows.find((r) => r.kind === 'MONTHLY_RESET')!;
      expect(reset).toMatchObject({
        points_delta: -10,
        coins_delta: 0,
        reserved_delta: 0,
        award_key: `reset:${userId}:2026-11-01`,
      });
      expect(reset.created_at.toISOString()).toBe('2026-11-01T00:00:10.000Z');
      // Order within one instant is not observable (random UUID ids, same fixed clock time);
      // reset-before-award is proven by the balance above: the old 10 Points were wiped, the new 5 kept.
      expect(rows.map((r) => r.kind).sort()).toEqual(['AWARD', 'AWARD', 'AWARD', 'MONTHLY_RESET']);
      await expectReconciled(userId);
    });

    it('resets only once per month, however many awards follow', async () => {
      clock.set('2026-10-31T23:00:00Z');
      const userId = await newStudent();
      await run((tx) => service.award(tx, { userId, key: 'task:oct', points: 5, coins: 30 }));

      clock.set('2026-11-01T00:00:10Z');
      await run((tx) => service.award(tx, { userId, key: 'task:nov1', points: 5, coins: 10 }));
      await run((tx) => service.award(tx, { userId, key: 'task:nov2', points: 5, coins: 10 }));

      expect(await wallet(userId)).toMatchObject({ pointsBalance: 10, coinsBalance: 50 });
      expect((await ledger(userId)).filter((r) => r.kind === 'MONTHLY_RESET')).toHaveLength(1);
      await expectReconciled(userId);
    });

    it('does not reset a wallet that is already in the current month', async () => {
      const userId = await newStudent();
      await run((tx) => service.award(tx, { userId, key: 'task:1', points: 5, coins: 10 }));
      await run((tx) => service.award(tx, { userId, key: 'task:2', points: 5, coins: 10 }));

      expect(await wallet(userId)).toMatchObject({ pointsBalance: 10 });
      expect((await ledger(userId)).filter((r) => r.kind === 'MONTHLY_RESET')).toEqual([]);
    });

    it('leaves a stale wallet with staked Points for the scheduler and still pays the award', async () => {
      clock.set('2026-10-31T23:00:00Z');
      const userId = await newStudent();
      await run((tx) => service.award(tx, { userId, key: 'task:oct', points: 5, coins: 30 }));
      // Simulate Points held in escrow (escrow itself arrives in S14a)
      await pool.query(
        `UPDATE wallets SET points_balance = 0, reserved_points = 5 WHERE user_id = $1`,
        [userId],
      );

      clock.set('2026-11-01T00:00:10Z');
      await run((tx) => service.award(tx, { userId, key: 'task:nov', points: 5, coins: 10 }));

      expect(await wallet(userId)).toEqual({
        pointsBalance: 5,
        reservedPoints: 5,
        coinsBalance: 40,
        lastResetMonth: '2026-10-01',
      });
      expect((await ledger(userId)).filter((r) => r.kind === 'MONTHLY_RESET')).toEqual([]);
    });

    it('resets a stale wallet that holds zero Points and records a zero delta', async () => {
      clock.set('2026-10-31T23:00:00Z');
      const userId = await newStudent();

      clock.set('2026-11-02T08:00:00Z');
      await run((tx) => service.award(tx, { userId, key: 'task:nov', points: 5, coins: 10 }));

      expect(await wallet(userId)).toMatchObject({ pointsBalance: 5, lastResetMonth: '2026-11-01' });
      const reset = (await ledger(userId)).find((r) => r.kind === 'MONTHLY_RESET')!;
      expect(reset.points_delta).toBe(0);
      await expectReconciled(userId);
    });

    it('rolls the reset back together with the award when the orchestrator rolls back', async () => {
      clock.set('2026-10-31T23:00:00Z');
      const userId = await newStudent();
      await run((tx) => service.award(tx, { userId, key: 'task:oct', points: 5, coins: 30 }));

      clock.set('2026-11-01T00:00:10Z');
      await expect(
        run(async (tx) => {
          await service.award(tx, { userId, key: 'task:nov', points: 5, coins: 10 });
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');

      expect(await wallet(userId)).toMatchObject({ pointsBalance: 5, lastResetMonth: '2026-10-01' });
      expect((await ledger(userId)).map((r) => r.kind)).toEqual(['AWARD']);
      await expectReconciled(userId);
    });
  });

  // ---- spendCoins ----

  describe('spendCoins (ADR-002 ASR 3)', () => {
    async function studentWithCoins(coins: number): Promise<string> {
      const userId = await newStudent();
      await run((tx) => service.award(tx, { userId, key: `seed:${userId}`, points: 5, coins }));
      return userId;
    }

    const spend = (userId: string, key: string, coins: number) => ({
      userId,
      key,
      coins,
      refType: 'REWARD',
      refId: 'reward-1',
    });

    it('deducts the cost once, records a REDEEM ledger row and leaves Points alone', async () => {
      const userId = await studentWithCoins(30);

      expect(await run((tx) => service.spendCoins(tx, spend(userId, 'purchase:r1', 12)))).toEqual({
        applied: true,
      });

      expect(await wallet(userId)).toMatchObject({ pointsBalance: 5, coinsBalance: 18 });
      const redeem = (await ledger(userId)).find((r) => r.kind === 'REDEEM')!;
      expect(redeem).toMatchObject({
        points_delta: 0,
        coins_delta: -12,
        award_key: 'purchase:r1',
        ref_type: 'REWARD',
        ref_id: 'reward-1',
      });
      await expectReconciled(userId);
    });

    it('charges once for a repeated key, even when Coins would now be too few', async () => {
      const userId = await studentWithCoins(15);
      await run((tx) => service.spendCoins(tx, spend(userId, 'purchase:r1', 12)));

      expect(await run((tx) => service.spendCoins(tx, spend(userId, 'purchase:r1', 12)))).toEqual({
        applied: false,
      });
      expect((await wallet(userId)).coinsBalance).toBe(3);
      expect((await ledger(userId)).filter((r) => r.kind === 'REDEEM')).toHaveLength(1);
      await expectReconciled(userId);
    });

    it('allows a deliberate second purchase with a new key', async () => {
      const userId = await studentWithCoins(30);
      await run((tx) => service.spendCoins(tx, spend(userId, 'purchase:r1', 10)));
      await run((tx) => service.spendCoins(tx, spend(userId, 'purchase:r2', 10)));
      expect((await wallet(userId)).coinsBalance).toBe(10);
    });

    it('spends the exact balance down to zero but not one Coin more', async () => {
      const userId = await studentWithCoins(10);
      await expect(run((tx) => service.spendCoins(tx, spend(userId, 'purchase:r1', 11)))).rejects.toThrow(
        InsufficientCoins,
      );
      expect((await wallet(userId)).coinsBalance).toBe(10);

      await run((tx) => service.spendCoins(tx, spend(userId, 'purchase:r2', 10)));
      expect((await wallet(userId)).coinsBalance).toBe(0);
      await expectReconciled(userId);
    });

    it('throws InsufficientCoins and leaves no ledger row, even if the caller catches it and commits', async () => {
      const userId = await studentWithCoins(5);

      const outcome = await run(async (tx) => {
        try {
          await service.spendCoins(tx, spend(userId, 'purchase:too-dear', 10));
          return 'spent';
        } catch (err) {
          return err instanceof InsufficientCoins ? 'insufficient' : 'other';
        }
      });

      expect(outcome).toBe('insufficient');
      expect((await wallet(userId)).coinsBalance).toBe(5);
      expect(await run((tx) => service.isProcessed(tx, 'purchase:too-dear'))).toBe(false);
      expect((await ledger(userId)).filter((r) => r.kind === 'REDEEM')).toEqual([]);
      await expectReconciled(userId);
    });

    it('lets only one of two simultaneous purchases succeed when Coins cover only one', async () => {
      const userId = await studentWithCoins(15);

      const results = await Promise.allSettled([
        run((tx) => service.spendCoins(tx, spend(userId, 'purchase:a', 10))),
        run((tx) => service.spendCoins(tx, spend(userId, 'purchase:b', 10))),
      ]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(InsufficientCoins);
      expect((await wallet(userId)).coinsBalance).toBe(5);
      expect((await ledger(userId)).filter((r) => r.kind === 'REDEEM')).toHaveLength(1);
      await expectReconciled(userId);
    });
  });

  // ---- negative balances impossible ----

  describe('negative balances are impossible', () => {
    it('rejects negative, fractional and non-numeric amounts before touching the database', async () => {
      const userId = await newStudent();
      const bad: Array<[number, number]> = [
        [-1, 0],
        [0, -5],
        [1.5, 0],
        [0, Number.NaN],
        [Number.POSITIVE_INFINITY, 0],
      ];
      for (const [points, coins] of bad) {
        await expect(
          run((tx) => service.award(tx, { userId, key: `bad:${points}:${coins}`, points, coins })),
        ).rejects.toThrow(InvalidEconomyAmount);
      }
      for (const coins of [0, -3, 2.5]) {
        await expect(
          run((tx) =>
            service.spendCoins(tx, { userId, key: `bad-spend:${coins}`, coins, refType: 'REWARD', refId: 'r' }),
          ),
        ).rejects.toThrow(InvalidEconomyAmount);
      }
      await expect(
        run((tx) => service.award(tx, { userId, key: '  ', points: 1, coins: 1 })),
      ).rejects.toThrow(InvalidEconomyAmount);

      expect(await wallet(userId)).toMatchObject({ pointsBalance: 0, coinsBalance: 0 });
      expect(await ledger(userId)).toEqual([]);
    });

    it('is backed by the database: a deduction below zero is refused by the CHECK constraint', async () => {
      const userId = await newStudent();
      await expect(
        pool.query(`UPDATE wallets SET coins_balance = coins_balance - 1 WHERE user_id = $1`, [userId]),
      ).rejects.toThrow(/coins_balance/);
      await expect(
        pool.query(`UPDATE wallets SET points_balance = points_balance - 1 WHERE user_id = $1`, [userId]),
      ).rejects.toThrow(/points_balance/);
    });
  });

  // ---- missing wallet ----

  describe('missing wallet', () => {
    it('award and spendCoins throw WalletNotFound and write nothing', async () => {
      await expect(
        run((tx) => service.award(tx, { userId: UNKNOWN_USER, key: 'task:x', points: 5, coins: 10 })),
      ).rejects.toThrow(WalletNotFound);
      await expect(
        run((tx) =>
          service.spendCoins(tx, { userId: UNKNOWN_USER, key: 'purchase:x', coins: 10, refType: 'REWARD', refId: 'r' }),
        ),
      ).rejects.toThrow(WalletNotFound);

      const { rows } = await pool.query(`SELECT 1 FROM economy_transactions`);
      expect(rows).toEqual([]);
    });
  });

  // ---- reconciliation over a mixed history ----

  it('keeps every wallet column equal to the sum of its ledger deltas over a mixed history', async () => {
    clock.set('2026-10-30T09:00:00Z');
    const a = await newStudent();
    const b = await newStudent();

    await run((tx) => service.award(tx, { userId: a, key: 'task:a1', points: 5, coins: 30 }));
    await run((tx) => service.award(tx, { userId: a, key: 'study:a1', points: 7, coins: 15 }));
    await run((tx) => service.award(tx, { userId: b, key: 'task:b1', points: 5, coins: 10 }));
    await run((tx) =>
      service.spendCoins(tx, { userId: a, key: 'purchase:a1', coins: 20, refType: 'REWARD', refId: 'r1' }),
    );

    clock.set('2026-11-03T09:00:00Z');
    await run((tx) => service.award(tx, { userId: a, key: 'task:a2', points: 5, coins: 20 }));
    await run((tx) => service.award(tx, { userId: b, key: 'task:b2', points: 5, coins: 20 }));
    await run((tx) =>
      service.spendCoins(tx, { userId: b, key: 'purchase:b1', coins: 25, refType: 'REWARD', refId: 'r2' }),
    );
    await run((tx) => service.award(tx, { userId: a, key: 'task:a2', points: 5, coins: 20 })); // repeat

    await expectReconciled(a);
    await expectReconciled(b);
    expect(await wallet(a)).toMatchObject({ pointsBalance: 5, coinsBalance: 45 });
    expect(await wallet(b)).toMatchObject({ pointsBalance: 5, coinsBalance: 5 });
  });
});