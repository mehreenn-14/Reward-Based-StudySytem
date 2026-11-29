import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import request from 'supertest';
import { createChallengeService } from '../src/challenge/index.js';
import { withTransaction } from '../src/data-access/tx.js';
import { PgEconomyService, type PointsChangedEvent } from '../src/economy/index.js';
import { createApp } from '../src/presentation/app.js';
import { ACCESS_TOKEN_COOKIE } from '../src/presentation/middleware/cookies.js';
import { createLocalJoseJwtVerifier } from '../src/presentation/middleware/jwt-verifier.js';
import { createSchedulerTick } from '../src/presentation/workers/scheduler.worker.js';
import { NoopReminderService } from '../src/reminder/index.js';
import { FixedClock } from '../src/shared/clock.js';
import { createUserService, FakeAuthGateway } from '../src/user/index.js';
import {
  cleanTestTables,
  createTestPool,
  ensureTestMigrationsApplied,
} from './setup/test-db.js';

function getAccessCookie(res: request.Response): string {
  const header = res.headers['set-cookie'];
  const cookies = !header ? [] : Array.isArray(header) ? header : [header];
  const found = cookies.find((c) => c.startsWith(`${ACCESS_TOKEN_COOKIE}=`));
  if (!found) {
    throw new Error('Missing access token cookie');
  }
  return found.split(';')[0]!;
}

describe('S14b Challenge settlement: winner, tie, window boundaries, reconciliation, and scheduler (BR-010, BR-011, AC-010, ADR-002, ADR-003)', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = createTestPool();
    await ensureTestMigrationsApplied(pool);
  });

  beforeEach(async () => {
    await cleanTestTables(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  async function setupEnv(initialIso = '2026-11-10T10:00:00.000Z') {
    const clock = new FixedClock(initialIso);
    const events: PointsChangedEvent[] = [];
    const economyService = new PgEconomyService(pool, clock, (ev) => {
      events.push(ev);
    });
    const challengeService = createChallengeService({ pool, economyService, clock });
    const reminderService = new NoopReminderService();
    const authGateway = await FakeAuthGateway.create({ clock });
    const userService = createUserService({
      pool,
      economyService,
      reminderService,
      challengeService,
      authGateway,
      clock,
      appBaseUrl: 'http://localhost:5173',
    });
    const jwtVerifier = createLocalJoseJwtVerifier({
      jwks: authGateway.getJwks(),
      issuer: authGateway.issuer,
      clock,
    });
    const app = createApp({
      checkHealth: async () => true,
      authMode: 'supabase',
      cookieSecure: false,
      userService,
      challengeService,
      jwtVerifier,
    });

    return { clock, events, economyService, challengeService, app };
  }

  async function createStudent(
    app: ReturnType<typeof createApp>,
    email: string,
    displayName: string,
  ): Promise<{ cookie: string; userId: string }> {
    const signUp = await request(app).post('/api/auth/sign-up').send({ email, password: 'password123' });
    expect(signUp.status).toBe(201);
    const cookie = getAccessCookie(signUp);
    const setup = await request(app)
      .post('/api/profile/setup')
      .set('Cookie', cookie)
      .send({ displayName, timezone: 'UTC' });
    expect(setup.status).toBe(200);
    return { cookie, userId: setup.body.id as string };
  }

  async function awardAt(
    economy: PgEconomyService,
    clock: FixedClock,
    atIso: string,
    userId: string,
    key: string,
    points: number,
    coins = 0,
  ) {
    const prev = clock.now();
    clock.set(atIso);
    await withTransaction(pool, (tx) => economy.award(tx, { userId, key, points, coins }));
    clock.set(prev);
  }

  async function readWallet(userId: string) {
    const { rows } = await pool.query<{
      points_balance: number;
      reserved_points: number;
      total_points: number;
      coins_balance: number;
    }>(
      `SELECT points_balance, reserved_points, total_points, coins_balance
       FROM wallets WHERE user_id = $1`,
      [userId],
    );
    return rows[0]!;
  }

  async function assertLedgerReconciles(userId: string) {
    const w = await readWallet(userId);
    const { rows } = await pool.query<{ p: number; r: number; c: number }>(
      `SELECT COALESCE(SUM(points_delta), 0)::int AS p,
              COALESCE(SUM(reserved_delta), 0)::int AS r,
              COALESCE(SUM(coins_delta), 0)::int AS c
       FROM economy_transactions
       WHERE user_id = $1`,
      [userId],
    );
    expect(w.points_balance).toBe(rows[0]!.p);
    expect(w.reserved_points).toBe(rows[0]!.r);
    expect(w.coins_balance).toBe(rows[0]!.c);
  }

  it('1, 3 & 9. winner receives 2x wager, loser loses wager, reserved_points = 0, coins untouched, combined total conserved, ledger reconciles', async () => {
    const { clock, events, economyService, challengeService, app } = await setupEnv('2026-11-10T10:00:00.000Z');
    const alice = await createStudent(app, 'w1@example.com', 'WinAlice');
    const bob = await createStudent(app, 'w2@example.com', 'LoseBob');

    await awardAt(economyService, clock, '2026-11-10T09:00:00.000Z', alice.userId, 'seed-a', 100, 30);
    await awardAt(economyService, clock, '2026-11-10T09:00:00.000Z', bob.userId, 'seed-b', 80, 20);

    const ch = await challengeService.send(alice.userId, {
      recipientId: bob.userId,
      wager: 40,
      deadline: '2026-11-12T10:00:00.000Z',
    });

    clock.set('2026-11-10T12:00:00.000Z');
    await challengeService.accept(bob.userId, ch.id);

    // Alice earns 15 points in window; Bob earns 10
    await awardAt(economyService, clock, '2026-11-11T10:00:00.000Z', alice.userId, 'a-win', 15, 0);
    await awardAt(economyService, clock, '2026-11-11T11:00:00.000Z', bob.userId, 'b-lose', 10, 50);

    const beforeTotal = (await readWallet(alice.userId)).total_points + (await readWallet(bob.userId)).total_points;

    events.length = 0;
    clock.set('2026-11-12T10:00:00.000Z');
    await challengeService.settleDue();

    const wa = await readWallet(alice.userId);
    const wb = await readWallet(bob.userId);
    expect(wa).toEqual({ points_balance: 155, reserved_points: 0, total_points: 155, coins_balance: 30 });
    expect(wb).toEqual({ points_balance: 50, reserved_points: 0, total_points: 50, coins_balance: 70 });
    expect(wa.total_points + wb.total_points).toBe(beforeTotal);
    expect(events.map((e) => e.userId).sort()).toEqual([alice.userId, bob.userId].sort());

    await assertLedgerReconciles(alice.userId);
    await assertLedgerReconciles(bob.userId);
  });

  it('2, 3 & 9. tie refunds each Student wager with ESCROW_REFUND and reconciles', async () => {
    const { clock, economyService, challengeService, app } = await setupEnv('2026-11-10T10:00:00.000Z');
    const alice = await createStudent(app, 't1@example.com', 'TieAlice');
    const bob = await createStudent(app, 't2@example.com', 'TieBob');

    await awardAt(economyService, clock, '2026-11-10T09:00:00.000Z', alice.userId, 'tie-a', 50, 0);
    await awardAt(economyService, clock, '2026-11-10T09:00:00.000Z', bob.userId, 'tie-b', 50, 0);

    const ch = await challengeService.send(alice.userId, {
      recipientId: bob.userId,
      wager: 30,
      deadline: '2026-11-12T10:00:00.000Z',
    });
    clock.set('2026-11-10T12:00:00.000Z');
    await challengeService.accept(bob.userId, ch.id);

    await awardAt(economyService, clock, '2026-11-11T10:00:00.000Z', alice.userId, 'tie-a2', 20, 0);
    await awardAt(economyService, clock, '2026-11-11T11:00:00.000Z', bob.userId, 'tie-b2', 20, 0);

    clock.set('2026-11-12T10:00:00.000Z');
    await challengeService.settleDue();

    expect(await readWallet(alice.userId)).toEqual({ points_balance: 70, reserved_points: 0, total_points: 70, coins_balance: 0 });
    expect(await readWallet(bob.userId)).toEqual({ points_balance: 70, reserved_points: 0, total_points: 70, coins_balance: 0 });
    await assertLedgerReconciles(alice.userId);
    await assertLedgerReconciles(bob.userId);
  });

  it('4 & 5. enforces [accepted_at, deadline) inclusive/exclusive boundaries, excludes late study and non-AWARD rows', async () => {
    const { clock, economyService, challengeService, app } = await setupEnv('2026-11-10T10:00:00.000Z');
    const alice = await createStudent(app, 'b1@example.com', 'BoundAlice');
    const bob = await createStudent(app, 'b2@example.com', 'BoundBob');

    // Before accepted_at (excluded)
    await awardAt(economyService, clock, '2026-11-10T11:59:59.999Z', alice.userId, 'pre-a', 100, 0);
    await awardAt(economyService, clock, '2026-11-10T11:59:59.999Z', bob.userId, 'pre-b', 20, 0);

    const ch = await challengeService.send(alice.userId, {
      recipientId: bob.userId,
      wager: 10,
      deadline: '2026-11-12T10:00:00.000Z',
    });

    clock.set('2026-11-10T12:00:00.000Z');
    await challengeService.accept(bob.userId, ch.id);

    // Exactly at accepted_at -> included for Bob (10)
    await awardAt(economyService, clock, '2026-11-10T12:00:00.000Z', bob.userId, 'at-acc', 10, 0);
    // Exactly at deadline & after deadline -> excluded for Alice (e.g. late study payment)
    await awardAt(economyService, clock, '2026-11-12T10:00:00.000Z', alice.userId, 'at-dl', 50, 0);
    await awardAt(economyService, clock, '2026-11-12T15:00:00.000Z', alice.userId, 'after-dl', 50, 0);

    clock.set('2026-11-12T16:00:00.000Z');
    await challengeService.settleDue();

    // Bob wins because 10 > 0 inside [accepted_at, deadline)
    const { rows } = await pool.query<{ state: string; winner_id: string | null }>(
      `SELECT state, winner_id FROM challenges WHERE id = $1`,
      [ch.id],
    );
    expect(rows[0]).toEqual({ state: 'RESOLVED', winner_id: bob.userId });
  });

  it('6 & 7. settleDue is idempotent under repeated & concurrent runs, and one failure does not block others', async () => {
    const { clock, economyService, challengeService, app } = await setupEnv('2026-11-10T10:00:00.000Z');
    const a = await createStudent(app, 'i1@example.com', 'IdemA');
    const b = await createStudent(app, 'i2@example.com', 'IdemB');
    const c = await createStudent(app, 'i3@example.com', 'IdemC');
    const d = await createStudent(app, 'i4@example.com', 'IdemD');

    await awardAt(economyService, clock, '2026-11-10T09:00:00.000Z', a.userId, 'ia', 50, 0);
    await awardAt(economyService, clock, '2026-11-10T09:00:00.000Z', b.userId, 'ib', 50, 0);
    await awardAt(economyService, clock, '2026-11-10T09:00:00.000Z', c.userId, 'ic', 50, 0);
    await awardAt(economyService, clock, '2026-11-10T09:00:00.000Z', d.userId, 'id', 50, 0);

    const ch1 = await challengeService.send(a.userId, { recipientId: b.userId, wager: 20, deadline: '2026-11-12T10:00:00.000Z' });
    const ch2 = await challengeService.send(c.userId, { recipientId: d.userId, wager: 20, deadline: '2026-11-12T10:00:00.000Z' });

    clock.set('2026-11-10T12:00:00.000Z');
    await challengeService.accept(b.userId, ch1.id);
    await challengeService.accept(d.userId, ch2.id);

    // Corrupt ch1 accepted_at to NULL so ch1 fails during settleDue; ch2 must still settle
    await pool.query(`UPDATE challenges SET accepted_at = NULL WHERE id = $1`, [ch1.id]);

    clock.set('2026-11-12T10:00:00.000Z');
    await Promise.all([challengeService.settleDue(), challengeService.settleDue()]);
    await challengeService.settleDue();

    const r1 = await pool.query<{ state: string }>(`SELECT state FROM challenges WHERE id = $1`, [ch1.id]);
    const r2 = await pool.query<{ state: string }>(`SELECT state FROM challenges WHERE id = $1`, [ch2.id]);
    expect(r1.rows[0]!.state).toBe('ACCEPTED');
    expect(r2.rows[0]!.state).toBe('RESOLVED');
    expect((await readWallet(c.userId)).points_balance).toBe(50);
  });

  it('8. expires due PENDING challenges with no balance change and leaves not-yet-due ACCEPTED untouched', async () => {
    const { clock, economyService, challengeService, app } = await setupEnv('2026-11-10T10:00:00.000Z');
    const a = await createStudent(app, 'e1@example.com', 'ExpA');
    const b = await createStudent(app, 'e2@example.com', 'ExpB');
    const c = await createStudent(app, 'e3@example.com', 'ExpC');

    await awardAt(economyService, clock, '2026-11-10T09:00:00.000Z', a.userId, 'ea', 40, 0);
    await awardAt(economyService, clock, '2026-11-10T09:00:00.000Z', c.userId, 'ec', 40, 0);

    const pendingCh = await challengeService.send(a.userId, { recipientId: b.userId, wager: 15, deadline: '2026-11-11T10:00:00.000Z' });
    const activeCh = await challengeService.send(a.userId, { recipientId: c.userId, wager: 10, deadline: '2026-11-15T10:00:00.000Z' });

    clock.set('2026-11-10T12:00:00.000Z');
    await challengeService.accept(c.userId, activeCh.id);

    clock.set('2026-11-12T00:00:00.000Z');
    await challengeService.settleDue();

    const pState = await pool.query<{ state: string }>(`SELECT state FROM challenges WHERE id = $1`, [pendingCh.id]);
    const aState = await pool.query<{ state: string }>(`SELECT state FROM challenges WHERE id = $1`, [activeCh.id]);
    expect(pState.rows[0]!.state).toBe('EXPIRED');
    expect(aState.rows[0]!.state).toBe('ACCEPTED');
    expect((await readWallet(a.userId)).reserved_points).toBe(10);
  });

  it('10 & 11. rollback publishes no PointsChanged, and scheduler runs settleDue before resetDue', async () => {
    const { clock, events, economyService, challengeService, app } = await setupEnv('2026-11-28T10:00:00.000Z');
    const a = await createStudent(app, 's1@example.com', 'SchedA');
    const b = await createStudent(app, 's2@example.com', 'SchedB');
    const c = await createStudent(app, 's3@example.com', 'SchedC');

    await awardAt(economyService, clock, '2026-11-28T09:00:00.000Z', a.userId, 'sa', 50, 0);
    await awardAt(economyService, clock, '2026-11-28T09:00:00.000Z', b.userId, 'sb', 50, 0);
    await awardAt(economyService, clock, '2026-11-28T09:00:00.000Z', c.userId, 'sc', 50, 0);

    const dueCh = await challengeService.send(a.userId, { recipientId: b.userId, wager: 20, deadline: '2026-11-30T23:00:00.000Z' });

    // Accept dueCh in Nov, roll back a manual settleEscrow and verify 0 events
    clock.set('2026-11-28T12:00:00.000Z');
    await challengeService.accept(b.userId, dueCh.id);
    events.length = 0;
    await expect(
      withTransaction(pool, async (tx) => {
        await economyService.settleEscrow(
          tx,
          { challengeId: dueCh.id, senderId: a.userId, recipientId: b.userId, wager: 20 },
          { type: 'TIE' },
        );
        throw new Error('force rollback');
      }),
    ).rejects.toThrow('force rollback');
    expect(events).toEqual([]);

    // Simulate a still-unsettled ACCEPTED challenge holding reserved_points across the tick
    // (inserted directly because send() enforces BR-010 same-UTC-month deadlines).
    await pool.query(
      `INSERT INTO challenges (sender_id, recipient_id, wager, deadline, state, accepted_at, created_at)
       VALUES ($1, $2, 10, '2026-12-10T10:00:00Z', 'ACCEPTED', '2026-11-28T12:00:00Z', '2026-11-28T10:00:00Z')`,
      [a.userId, c.userId],
    );
    await pool.query(
      `UPDATE wallets SET points_balance = points_balance - 10, reserved_points = reserved_points + 10 WHERE user_id IN ($1, $2)`,
      [a.userId, c.userId],
    );

    // On 2026-12-01T00:01:00Z: scheduler settles dueCh first (freeing b's reserve -> b IS reset!), while a & c still hold activeCh reserve -> skipped!
    clock.set('2026-12-01T00:01:00.000Z');
    const tick = createSchedulerTick({
      economyService,
      reminderService: new NoopReminderService(),
      clock,
      settleDue: () => challengeService.settleDue(),
    });
    await tick();

    expect((await readWallet(b.userId)).reserved_points).toBe(0);
    expect((await readWallet(b.userId)).points_balance).toBe(0); // settled then reset in same tick!
    expect((await readWallet(c.userId)).reserved_points).toBe(10); // activeCh still skipped
  });

  it('12 & 13. accept and settle on different challenges do not deadlock, and API returns result with no email/timezone/Coins', async () => {
    const { clock, economyService, challengeService, app } = await setupEnv('2026-11-10T10:00:00.000Z');
    const a = await createStudent(app, 'r1@example.com', 'RaceA');
    const b = await createStudent(app, 'r2@example.com', 'RaceB');
    const c = await createStudent(app, 'r3@example.com', 'RaceC');

    await awardAt(economyService, clock, '2026-11-10T09:00:00.000Z', a.userId, 'ra', 100, 0);
    await awardAt(economyService, clock, '2026-11-10T09:00:00.000Z', b.userId, 'rb', 100, 0);
    await awardAt(economyService, clock, '2026-11-10T09:00:00.000Z', c.userId, 'rc', 100, 0);

    const dueCh = await challengeService.send(a.userId, { recipientId: b.userId, wager: 10, deadline: '2026-11-11T10:00:00.000Z' });
    clock.set('2026-11-10T12:00:00.000Z');
    await challengeService.accept(b.userId, dueCh.id);

    const newCh = await challengeService.send(c.userId, { recipientId: a.userId, wager: 10, deadline: '2026-11-15T10:00:00.000Z' });
    await awardAt(economyService, clock, '2026-11-10T13:00:00.000Z', a.userId, 'ra-win', 25, 0);

    clock.set('2026-11-11T11:00:00.000Z');
    await Promise.all([
      challengeService.settleDue(),
      challengeService.accept(a.userId, newCh.id),
    ]);

    // Re-sign in at the advanced clock time because initial access cookies expire after 1 hour.
    const aSignIn = await request(app).post('/api/auth/sign-in').send({ email: 'r1@example.com', password: 'password123' });
    const bSignIn = await request(app).post('/api/auth/sign-in').send({ email: 'r2@example.com', password: 'password123' });
    const cSignIn = await request(app).post('/api/auth/sign-in').send({ email: 'r3@example.com', password: 'password123' });
    expect(aSignIn.status).toBe(200);
    expect(bSignIn.status).toBe(200);
    expect(cSignIn.status).toBe(200);
    const aCookie = getAccessCookie(aSignIn);
    const bCookie = getAccessCookie(bSignIn);
    const cCookie = getAccessCookie(cSignIn);

    const aList = await request(app).get('/api/challenges').set('Cookie', aCookie);
    expect(aList.status).toBe(200);
    const resolved = (aList.body.challenges as Array<Record<string, unknown>>).find((x) => x.id === dueCh.id);
    expect(resolved).toMatchObject({ state: 'RESOLVED', result: 'WON', wager: 10 });
    expect(resolved).not.toHaveProperty('email');
    expect(resolved).not.toHaveProperty('userTimezone');
    expect(resolved).not.toHaveProperty('coinsBalance');

    const bList = await request(app).get('/api/challenges').set('Cookie', bCookie);
    expect(bList.status).toBe(200);
    const bResolved = (bList.body.challenges as Array<Record<string, unknown>>).find((x) => x.id === dueCh.id);
    expect(bResolved).toMatchObject({ state: 'RESOLVED', result: 'LOST', wager: 10 });

    const cList = await request(app).get('/api/challenges').set('Cookie', cCookie);
    expect(cList.status).toBe(200);
    expect((cList.body.challenges as Array<Record<string, unknown>>).find((x) => x.id === dueCh.id)).toBeUndefined();
  });
});
