import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { withTransaction } from '../src/data-access/tx.js';
import {
  InMemoryEconomyService,
  InsufficientCoins,
  InsufficientPoints,
  InvalidEconomyAmount,
  PgEconomyService,
  taskAwardFor,
  WalletNotFound,
  type EconomyService,
  type PointsChangedHandler,
} from '../src/economy/index.js';
import { FixedClock } from '../src/shared/clock.js';
import { DOMAIN_CONFIG } from '../src/shared/config.js';
import type { AfterCommitCallback, Tx } from '../src/shared/types.js';
import { createTestPool, ensureTestMigrationsApplied } from './setup/test-db.js';

const UNKNOWN_USER = '00000000-0000-0000-0000-000000000001';

interface ContractSubject {
  service: EconomyService;
  createStudent: () => Promise<string>;
  runTx: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;
}

/**
 * Shared contract test suite (S0 rule: one contract, both implementations).
 * Runs identically against InMemoryEconomyService (S0 stub) and PgEconomyService (S4 real).
 */
function runEconomyContractTests(
  label: string,
  createSubject: (
    clock: FixedClock,
    onPointsChanged?: PointsChangedHandler,
  ) => Promise<ContractSubject>,
): void {
  describe(`EconomyService shared contract — ${label}`, () => {
    let clock: FixedClock;
    let subject: ContractSubject;

    beforeEach(async () => {
      clock = new FixedClock('2026-11-25T10:00:00Z');
      subject = await createSubject(clock);
    });

    it('createWallet creates a zero wallet and is idempotent without altering balances', async () => {
      const userId = await subject.createStudent();
      expect(await subject.service.getBalances(userId)).toEqual({
        points: 0,
        stakedPoints: 0,
        totalPoints: 0,
        coins: 0,
      });

      await subject.runTx((tx) =>
        subject.service.award(tx, { userId, key: `task:${userId}:init`, points: 5, coins: 30 }),
      );
      await subject.runTx((tx) => subject.service.createWallet(tx, userId));
      await subject.runTx((tx) => subject.service.createWallet(tx, userId));

      expect(await subject.service.getBalances(userId)).toEqual({
        points: 5,
        stakedPoints: 0,
        totalPoints: 5,
        coins: 30,
      });
    });

    it('getBalances is read-only and throws WalletNotFound for a missing wallet', async () => {
      await expect(subject.service.getBalances(UNKNOWN_USER)).rejects.toThrow(WalletNotFound);

      const userId = await subject.createStudent();
      await subject.runTx((tx) =>
        subject.service.award(tx, { userId, key: `task:${userId}:read`, points: 5, coins: 20 }),
      );

      const firstRead = await subject.service.getBalances(userId);
      const secondRead = await subject.service.getBalances(userId);
      expect(firstRead).toEqual({ points: 5, stakedPoints: 0, totalPoints: 5, coins: 20 });
      expect(secondRead).toEqual(firstRead);
    });

    it.each([
      ['HIGH', 30],
      ['MEDIUM', 20],
      ['LOW', 10],
    ] as const)(
      'award credits %s priority Task amounts (5 Points, %i Coins) once and marks the key processed (BR-014, AC-006)',
      async (priority, coins) => {
        const userId = await subject.createStudent();
        const key = `task:${userId}:t-${priority}`;
        const award = taskAwardFor(priority);
        expect(award).toEqual({ points: 5, coins });

        expect(await subject.runTx((tx) => subject.service.isProcessed(tx, key))).toBe(false);

        const first = await subject.runTx((tx) =>
          subject.service.award(tx, {
            userId,
            key,
            points: award.points,
            coins: award.coins,
            refType: 'TASK',
            refId: `t-${priority}`,
          }),
        );
        expect(first).toEqual({ applied: true });
        expect(await subject.runTx((tx) => subject.service.isProcessed(tx, key))).toBe(true);
        expect(await subject.service.getBalances(userId)).toEqual({
          points: 5,
          stakedPoints: 0,
          totalPoints: 5,
          coins,
        });

        // Duplicate key returns applied:false and changes nothing
        const repeat = await subject.runTx((tx) =>
          subject.service.award(tx, {
            userId,
            key,
            points: award.points,
            coins: award.coins,
            refType: 'TASK',
            refId: `t-${priority}`,
          }),
        );
        expect(repeat).toEqual({ applied: false });
        expect(await subject.service.getBalances(userId)).toEqual({
          points: 5,
          stakedPoints: 0,
          totalPoints: 5,
          coins,
        });
      },
    );

    it('spendCoins deducts once per purchase key, enforces sufficient Coins, and allows deliberate repeats with new keys', async () => {
      const userId = await subject.createStudent();
      await subject.runTx((tx) =>
        subject.service.award(tx, { userId, key: `seed:${userId}`, points: 5, coins: 25 }),
      );

      const firstKey = `purchase:${userId}:req-1`;
      expect(await subject.runTx((tx) => subject.service.isProcessed(tx, firstKey))).toBe(false);

      const spent = await subject.runTx((tx) =>
        subject.service.spendCoins(tx, {
          userId,
          key: firstKey,
          coins: 15,
          refType: 'REWARD',
          refId: 'reward-1',
        }),
      );
      expect(spent).toEqual({ applied: true });
      expect(await subject.runTx((tx) => subject.service.isProcessed(tx, firstKey))).toBe(true);
      expect(await subject.service.getBalances(userId)).toEqual({
        points: 5,
        stakedPoints: 0,
        totalPoints: 5,
        coins: 10,
      });

      // Repeat with same purchase key returns applied:false even though remaining Coins (10) < 15
      const repeated = await subject.runTx((tx) =>
        subject.service.spendCoins(tx, {
          userId,
          key: firstKey,
          coins: 15,
          refType: 'REWARD',
          refId: 'reward-1',
        }),
      );
      expect(repeated).toEqual({ applied: false });
      expect((await subject.service.getBalances(userId)).coins).toBe(10);

      // New purchase key exceeding remaining Coins throws InsufficientCoins without marking key processed
      const tooExpensiveKey = `purchase:${userId}:req-2`;
      await expect(
        subject.runTx((tx) =>
          subject.service.spendCoins(tx, {
            userId,
            key: tooExpensiveKey,
            coins: 11,
            refType: 'REWARD',
            refId: 'reward-1',
          }),
        ),
      ).rejects.toThrow(InsufficientCoins);
      expect(await subject.runTx((tx) => subject.service.isProcessed(tx, tooExpensiveKey))).toBe(false);
      expect((await subject.service.getBalances(userId)).coins).toBe(10);

      // Exact remaining balance succeeds down to zero
      const exactKey = `purchase:${userId}:req-3`;
      expect(
        await subject.runTx((tx) =>
          subject.service.spendCoins(tx, {
            userId,
            key: exactKey,
            coins: 10,
            refType: 'REWARD',
            refId: 'reward-1',
          }),
        ),
      ).toEqual({ applied: true });
      expect((await subject.service.getBalances(userId)).coins).toBe(0);
    });

    it('rejects invalid amounts/keys and throws WalletNotFound when wallet is missing', async () => {
      const userId = await subject.createStudent();

      for (const [points, coins] of [
        [-1, 0],
        [0, -5],
        [1.5, 0],
        [0, Number.NaN],
      ] as const) {
        await expect(
          subject.runTx((tx) =>
            subject.service.award(tx, { userId, key: `bad:${points}:${coins}`, points, coins }),
          ),
        ).rejects.toThrow(InvalidEconomyAmount);
      }

      for (const coins of [0, -2, 1.5]) {
        await expect(
          subject.runTx((tx) =>
            subject.service.spendCoins(tx, {
              userId,
              key: `bad-spend:${coins}`,
              coins,
              refType: 'REWARD',
              refId: 'r1',
            }),
          ),
        ).rejects.toThrow(InvalidEconomyAmount);
      }

      await expect(
        subject.runTx((tx) => subject.service.award(tx, { userId, key: '   ', points: 1, coins: 1 })),
      ).rejects.toThrow(InvalidEconomyAmount);

      await expect(
        subject.runTx((tx) =>
          subject.service.award(tx, { userId: UNKNOWN_USER, key: 'task:missing:1', points: 5, coins: 10 }),
        ),
      ).rejects.toThrow(WalletNotFound);

      await expect(
        subject.runTx((tx) =>
          subject.service.spendCoins(tx, {
            userId: UNKNOWN_USER,
            key: 'purchase:missing:1',
            coins: 10,
            refType: 'REWARD',
            refId: 'r1',
          }),
        ),
      ).rejects.toThrow(WalletNotFound);
    });

    it('publishes PointsChanged only after commit when points > 0 (never for points === 0, duplicates, or rollback)', async () => {
      const handler = vi.fn<PointsChangedHandler>();
      const evtSubject = await createSubject(clock, handler);
      const userId = await evtSubject.createStudent();

      // points === 0 (e.g., Coin-only study payment): must NOT publish PointsChanged
      const zeroPoints = await evtSubject.runTx((tx) =>
        evtSubject.service.award(tx, { userId, key: `study:${userId}:s1:1:2026-11-25`, points: 0, coins: 1 }),
      );
      expect(zeroPoints).toEqual({ applied: true });
      expect(handler).not.toHaveBeenCalled();

      // points > 0 committed: publishes once after commit
      await evtSubject.runTx((tx) =>
        evtSubject.service.award(tx, { userId, key: `task:${userId}:evt1`, points: 5, coins: 10 }),
      );
      expect(handler).toHaveBeenCalledTimes(1);
      expect(handler).toHaveBeenCalledWith({ userId });

      // Duplicate key: does NOT publish again
      handler.mockClear();
      const dup = await evtSubject.runTx((tx) =>
        evtSubject.service.award(tx, { userId, key: `task:${userId}:evt1`, points: 5, coins: 10 }),
      );
      expect(dup).toEqual({ applied: false });
      expect(handler).not.toHaveBeenCalled();

      // Rolled-back transaction: discards afterCommit callback and publishes nothing
      await expect(
        evtSubject.runTx(async (tx) => {
          await evtSubject.service.award(tx, {
            userId,
            key: `task:${userId}:rollback-evt`,
            points: 5,
            coins: 10,
          });
          throw new Error('orchestrator rollback');
        }),
      ).rejects.toThrow('orchestrator rollback');
      expect(handler).not.toHaveBeenCalled();
    });
  });
}

// ---- Shared contract runner for InMemoryEconomyService (S0 stub) ----

function runStubTx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  const callbacks: AfterCommitCallback[] = [];
  const stubTx: Tx = {
    async query() {
      throw new Error('InMemoryEconomyService stub must not run SQL queries');
    },
    afterCommit(cb: AfterCommitCallback) {
      callbacks.push(cb);
    },
  };
  return (async () => {
    const result = await fn(stubTx);
    for (const cb of callbacks) {
      await cb();
    }
    return result;
  })();
}

let stubUserSeq = 0;

runEconomyContractTests('InMemoryEconomyService (S0 stub)', async (clock, onPointsChanged) => {
  const service = new InMemoryEconomyService(clock, onPointsChanged);
  return {
    service,
    runTx: runStubTx,
    async createStudent() {
      stubUserSeq += 1;
      const userId = `stub-user-${stubUserSeq}`;
      await runStubTx((tx) => service.createWallet(tx, userId));
      return userId;
    },
  };
});

// ---- Stub-only verification of later-slice methods (keeps S0 stub contract working for S5/S6/S14) ----

describe('InMemoryEconomyService later-slice stub methods (S0 baseline for S12/S14)', () => {
  it('supports escrow, settleEscrow (winner and tie/cancel), earnedPoints, and resetDue', async () => {
    const clock = new FixedClock('2026-11-25T10:00:00Z');
    const stub = new InMemoryEconomyService(clock);
    await runStubTx(async (tx) => {
      await stub.createWallet(tx, 'alice');
      await stub.createWallet(tx, 'bob');
      await stub.award(tx, { userId: 'alice', key: 'task:alice:1', points: 20, coins: 10 });
      await stub.award(tx, { userId: 'bob', key: 'task:bob:1', points: 10, coins: 10 });
    });

    await expect(
      runStubTx((tx) =>
        stub.escrow(tx, { challengeId: 'ch-1', senderId: 'alice', recipientId: 'bob', wager: 15 }),
      ),
    ).rejects.toThrow(InsufficientPoints);

    const ch1 = { challengeId: 'ch-1', senderId: 'alice', recipientId: 'bob', wager: 10 };
    await runStubTx((tx) => stub.escrow(tx, ch1));
    expect(await stub.getBalances('alice')).toEqual({
      points: 10,
      stakedPoints: 10,
      totalPoints: 20,
      coins: 10,
    });

    expect((await stub.resetDue()).skippedUserIds.sort()).toEqual(['alice', 'bob']);

    const from = new Date('2026-11-25T10:30:00Z');
    clock.set('2026-11-25T11:00:00Z');
    await runStubTx((tx) =>
      stub.award(tx, { userId: 'alice', key: 'task:alice:2', points: 5, coins: 30 }),
    );
    const to = new Date('2026-11-25T12:00:00Z');
    expect(await runStubTx((tx) => stub.earnedPoints(tx, 'alice', from, to))).toBe(5);

    await runStubTx((tx) => stub.settleEscrow(tx, ch1, { type: 'WINNER', winnerId: 'alice' }));
    expect(await stub.getBalances('alice')).toEqual({
      points: 35,
      stakedPoints: 0,
      totalPoints: 35,
      coins: 40,
    });
    expect(await stub.getBalances('bob')).toEqual({
      points: 0,
      stakedPoints: 0,
      totalPoints: 0,
      coins: 10,
    });

    await runStubTx((tx) =>
      stub.award(tx, { userId: 'bob', key: 'task:bob:2', points: 10, coins: 0 }),
    );
    const ch2 = { challengeId: 'ch-2', senderId: 'alice', recipientId: 'bob', wager: 5 };
    await runStubTx((tx) => stub.escrow(tx, ch2));
    await runStubTx((tx) => stub.settleEscrow(tx, ch2, { type: 'TIE' }));
    expect((await stub.getBalances('alice')).points).toBe(35);
    expect((await stub.getBalances('bob')).points).toBe(10);

    expect((await stub.resetDue()).skippedUserIds).toEqual([]);
    expect(await stub.getBalances('alice')).toEqual({
      points: 0,
      stakedPoints: 0,
      totalPoints: 0,
      coins: 40,
    });
  });
});

// ---- Shared contract runner + Pg-only database, concurrency & reset tests ----

interface WalletRow {
  pointsBalance: number;
  reservedPoints: number;
  totalPoints: number;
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

describe('PgEconomyService (S4: ADR-002, ADR-003, ADR-004; FR-006, BR-013, BR-014, AC-006)', () => {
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

  async function newStudent(targetService: PgEconomyService = service): Promise<string> {
    counter += 1;
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO user_profiles (auth_subject, email) VALUES ($1, $2) RETURNING id`,
      [`sub-${counter}`, `s${counter}@example.com`],
    );
    const userId = rows[0]!.id;
    await withTransaction(pool, (tx) => targetService.createWallet(tx, userId));
    return userId;
  }

  async function wallet(userId: string): Promise<WalletRow> {
    const { rows } = await pool.query<{
      points_balance: number;
      reserved_points: number;
      total_points: number;
      coins_balance: number;
      last_reset_month: string;
    }>(
      `SELECT points_balance, reserved_points, total_points, coins_balance,
              last_reset_month::text AS last_reset_month
       FROM wallets WHERE user_id = $1`,
      [userId],
    );
    const r = rows[0]!;
    return {
      pointsBalance: r.points_balance,
      reservedPoints: r.reserved_points,
      totalPoints: r.total_points,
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

  // Run the shared contract suite against PgEconomyService
  runEconomyContractTests('PgEconomyService (S4 PostgreSQL)', async (sharedClock, onPointsChanged) => {
    const pgService = new PgEconomyService(pool, sharedClock, onPointsChanged);
    return {
      service: pgService,
      runTx: (fn) => withTransaction(pool, fn),
      createStudent: () => newStudent(pgService),
    };
  });

  // ---- Pg-only: later-slice methods remain 501 NOT_IMPLEMENTED ----

  it('leaves later-slice methods (escrow, settleEscrow, earnedPoints, resetDue) as 501 NOT_IMPLEMENTED', async () => {
    const asContract: EconomyService = service;
    const ch = { challengeId: 'ch-1', senderId: UNKNOWN_USER, recipientId: UNKNOWN_USER, wager: 5 };

    await expect(run((tx) => asContract.escrow(tx, ch))).rejects.toMatchObject({
      code: 'NOT_IMPLEMENTED',
      httpStatus: 501,
    });
    await expect(run((tx) => asContract.settleEscrow(tx, ch, { type: 'TIE' }))).rejects.toMatchObject({
      code: 'NOT_IMPLEMENTED',
      httpStatus: 501,
    });
    await expect(
      run((tx) => asContract.earnedPoints(tx, UNKNOWN_USER, new Date(), new Date())),
    ).rejects.toMatchObject({
      code: 'NOT_IMPLEMENTED',
      httpStatus: 501,
    });
    await expect(asContract.resetDue()).rejects.toMatchObject({
      code: 'NOT_IMPLEMENTED',
      httpStatus: 501,
    });
  });

  // ---- Pg-only: createWallet clock & getBalances with staked Points ----

  describe('Pg-only createWallet and getBalances', () => {
    it('uses the injected clock, not the system clock, for last_reset_month', async () => {
      clock.set('2027-02-14T12:00:00Z');
      const userId = await newStudent();
      expect((await wallet(userId)).lastResetMonth).toBe('2027-02-01');
    });

    it('getBalances returns points, stakedPoints, totalPoints, and coins without mutating a stale wallet', async () => {
      clock.set('2026-10-31T23:00:00Z');
      const userId = await newStudent();
      await run((tx) => service.award(tx, { userId, key: 'task:oct:bal', points: 15, coins: 40 }));
      await pool.query(
        `UPDATE wallets SET points_balance = 10, reserved_points = 5 WHERE user_id = $1`,
        [userId],
      );

      // Advance into next UTC month: getBalances must read only and never reset
      clock.set('2026-11-02T12:00:00Z');
      expect(await service.getBalances(userId)).toEqual({
        points: 10,
        stakedPoints: 5,
        totalPoints: 15,
        coins: 40,
      });
      expect((await wallet(userId)).lastResetMonth).toBe('2026-10-01');
      expect((await ledger(userId)).filter((r) => r.kind === 'MONTHLY_RESET')).toEqual([]);
    });
  });

  // ---- Pg-only: ledger row details & concurrency ----

  describe('Pg-only award ledger details & concurrency', () => {
    it.each([
      ['HIGH', 30],
      ['MEDIUM', 20],
      ['LOW', 10],
    ] as const)('writes exact AWARD ledger row with clock created_at for %s priority', async (priority, coins) => {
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
      expect(rows[0]!.created_at.toISOString()).toBe('2026-11-25T10:00:00.000Z');
      await expectReconciled(userId);
    });

    it('returns applied:false and changes nothing on repeated calls inside the same and later transactions', async () => {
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

    it('adds up all concurrent awards with distinct keys without losing updates', async () => {
      const userId = await newStudent();
      const inputs = [
        { userId, key: `task:${userId}:c1`, points: 5, coins: 30, refType: 'TASK', refId: 'c1' },
        { userId, key: `task:${userId}:c2`, points: 5, coins: 20, refType: 'TASK', refId: 'c2' },
        { userId, key: `task:${userId}:c3`, points: 5, coins: 10, refType: 'TASK', refId: 'c3' },
        { userId, key: `study:${userId}:s1:1:2026-11-25`, points: 7, coins: 15, refType: 'STUDY', refId: 's1' },
      ];

      const results = await Promise.all(inputs.map((input) => run((tx) => service.award(tx, input))));
      expect(results).toEqual([
        { applied: true },
        { applied: true },
        { applied: true },
        { applied: true },
      ]);

      expect(await service.getBalances(userId)).toEqual({
        points: 22,
        stakedPoints: 0,
        totalPoints: 22,
        coins: 75,
      });
      expect(await ledger(userId)).toHaveLength(4);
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

    it('isProcessed is false and writes nothing when an award transaction rolls back', async () => {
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

  // ---- Pg-only: PointsChanged across stale resets ----

  describe('Pg-only PointsChanged event with guarded stale-wallet reset (ADR-004)', () => {
    it('publishes PointsChanged once for each committed award in separate transactions', async () => {
      const handler = vi.fn<PointsChangedHandler>();
      const svc = new PgEconomyService(pool, clock, handler);
      const userId = await newStudent(svc);

      await withTransaction(pool, (tx) =>
        svc.award(tx, { userId, key: `task:${userId}:evtA`, points: 5, coins: 10 }),
      );
      await withTransaction(pool, (tx) =>
        svc.award(tx, { userId, key: `task:${userId}:evtB`, points: 5, coins: 10 }),
      );

      expect(handler).toHaveBeenCalledTimes(2);
    });

    it('publishes PointsChanged when a zero-point award triggers a stale reset that clears non-zero Points, but not when prior Points were 0', async () => {
      const handler = vi.fn<PointsChangedHandler>();
      const svc = new PgEconomyService(pool, clock, handler);

      // Student A: had 10 Points in October -> zero-point award in November drops total_points 10 -> 0
      clock.set('2026-10-31T23:00:00Z');
      const userA = await newStudent(svc);
      const userB = await newStudent(svc);
      await withTransaction(pool, (tx) =>
        svc.award(tx, { userId: userA, key: 'task:a:oct', points: 10, coins: 10 }),
      );
      handler.mockClear();

      clock.set('2026-11-01T00:05:00Z');
      await withTransaction(pool, (tx) =>
        svc.award(tx, { userId: userA, key: 'study:a:nov:1', points: 0, coins: 1 }),
      );
      expect(handler).toHaveBeenCalledTimes(1);
      expect(handler).toHaveBeenCalledWith({ userId: userA });

      // Student B: had 0 Points in October -> zero-point award in November keeps total_points at 0
      handler.mockClear();
      await withTransaction(pool, (tx) =>
        svc.award(tx, { userId: userB, key: 'study:b:nov:1', points: 0, coins: 1 }),
      );
      expect(handler).not.toHaveBeenCalled();
    });
  });

  // ---- taskAwardFor helper ----

  describe('taskAwardFor helper (BR-014)', () => {
    it.each([
      ['HIGH', 5, 30],
      ['MEDIUM', 5, 20],
      ['LOW', 5, 10],
    ] as const)('%s returns {points: %i, coins: %i} from DOMAIN_CONFIG constants', (priority, points, coins) => {
      expect(taskAwardFor(priority)).toEqual({ points, coins });
    });
  });

  // ---- Pg-only: guarded stale-wallet reset inside award ----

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
        totalPoints: 5,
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
        totalPoints: 10,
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

  // ---- Pg-only: spendCoins concurrency, ledger & error-catch safety ----

  describe('Pg-only spendCoins ledger and concurrency (ADR-002 ASR 3)', () => {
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

    it('records a REDEEM ledger row with negative coins_delta and leaves Points alone', async () => {
      const userId = await studentWithCoins(30);

      expect(await run((tx) => service.spendCoins(tx, spend(userId, 'purchase:r1', 12)))).toEqual({
        applied: true,
      });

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

  // ---- Pg-only: reconciliation over a mixed history ----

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
