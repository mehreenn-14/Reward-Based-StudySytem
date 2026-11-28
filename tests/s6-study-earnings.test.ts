import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import request from 'supertest';
import {
  PgEconomyService,
  type AppliedResult,
  type AwardInput,
  type ChallengeEscrowInput,
  type ChallengeSettlementOutcome,
  type EconomyService,
  type LeaderboardSnapshots,
  type PointsChangedHandler,
  type ResetDueResult,
  type SpendCoinsInput,
  type WalletBalances,
} from '../src/economy/index.js';
import { createApp } from '../src/presentation/app.js';
import { ACCESS_TOKEN_COOKIE } from '../src/presentation/middleware/cookies.js';
import { createLocalJoseJwtVerifier } from '../src/presentation/middleware/jwt-verifier.js';
import { NoopReminderService } from '../src/reminder/index.js';
import { FixedClock } from '../src/shared/clock.js';
import type { Tx } from '../src/shared/types.js';
import { buildStudyAwardKey, createStudyService } from '../src/study/index.js';
import { createUserService, FakeAuthGateway } from '../src/user/index.js';
import {
  cleanTestTables,
  createTestPool,
  ensureTestMigrationsApplied,
} from './setup/test-db.js';

/**
 * Spy wrapper delegating all EconomyService calls to the real PgEconomyService.
 * Records every award call and allows injecting a transient failure to verify atomic rollback.
 */
class SpyPgEconomyService implements EconomyService {
  readonly awardCalls: AwardInput[] = [];
  failNextAwardWith: Error | null = null;

  constructor(private readonly inner: PgEconomyService) {}

  async award(tx: Tx, input: AwardInput): Promise<AppliedResult> {
    this.awardCalls.push({ ...input });
    if (this.failNextAwardWith) {
      const err = this.failNextAwardWith;
      this.failNextAwardWith = null;
      throw err;
    }
    return this.inner.award(tx, input);
  }

  spendCoins(tx: Tx, input: SpendCoinsInput): Promise<AppliedResult> {
    return this.inner.spendCoins(tx, input);
  }

  isProcessed(tx: Tx, key: string): Promise<boolean> {
    return this.inner.isProcessed(tx, key);
  }

  escrow(tx: Tx, challenge: ChallengeEscrowInput): Promise<void> {
    return this.inner.escrow(tx, challenge);
  }

  settleEscrow(
    tx: Tx,
    challenge: ChallengeEscrowInput,
    outcome: ChallengeSettlementOutcome,
  ): Promise<void> {
    return this.inner.settleEscrow(tx, challenge, outcome);
  }

  earnedPoints(tx: Tx, userId: string, from: Date, to: Date): Promise<number> {
    return this.inner.earnedPoints(tx, userId, from, to);
  }

  resetDue(): Promise<ResetDueResult> {
    return this.inner.resetDue();
  }

  createWallet(tx: Tx, userId: string): Promise<void> {
    return this.inner.createWallet(tx, userId);
  }

  getBalances(userId: string): Promise<WalletBalances> {
    return this.inner.getBalances(userId);
  }

  getLeaderboard(connectedUserIds: string[]): Promise<LeaderboardSnapshots> {
    return this.inner.getLeaderboard(connectedUserIds);
  }
}

function getAccessCookie(res: request.Response): string {
  const header = res.headers['set-cookie'];
  const cookies = !header ? [] : Array.isArray(header) ? header : [header];
  const found = cookies.find((c) => c.startsWith(`${ACCESS_TOKEN_COOKIE}=`));
  if (!found) {
    throw new Error('Missing access token cookie');
  }
  return found.split(';')[0]!;
}

async function assertLedgerReconciles(pool: Pool, userId: string): Promise<void> {
  const walletRes = await pool.query<{
    points_balance: number;
    reserved_points: number;
    coins_balance: number;
  }>(
    `SELECT points_balance, reserved_points, coins_balance
     FROM wallets
     WHERE user_id = $1`,
    [userId],
  );
  expect(walletRes.rows).toHaveLength(1);
  const wallet = walletRes.rows[0]!;

  const ledgerRes = await pool.query<{ p: number; r: number; c: number }>(
    `SELECT COALESCE(SUM(points_delta), 0)::int AS p,
            COALESCE(SUM(reserved_delta), 0)::int AS r,
            COALESCE(SUM(coins_delta), 0)::int AS c
     FROM economy_transactions
     WHERE user_id = $1`,
    [userId],
  );
  const sums = ledgerRes.rows[0]!;

  expect(wallet.points_balance).toBe(sums.p);
  expect(wallet.reserved_points).toBe(sums.r);
  expect(wallet.coins_balance).toBe(sums.c);
}

describe('S6 Study Earnings Key Checks (FR-006, BR-005, BR-013, BR-015, BR-019, NFR-003, AC-006, AC-014, AC-022, ADR-001, ADR-002, ADR-003)', () => {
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

  async function buildRealApp(
    clock = new FixedClock('2026-11-28T10:00:00.000Z'),
    onPointsChanged: PointsChangedHandler = () => undefined,
  ) {
    const authGateway = await FakeAuthGateway.create({ clock });
    const realEconomy = new PgEconomyService(pool, clock, onPointsChanged);
    const economyService = new SpyPgEconomyService(realEconomy);
    const reminderService = new NoopReminderService();
    const userService = createUserService({
      pool,
      economyService,
      reminderService,
      authGateway,
      clock,
      appBaseUrl: 'http://localhost:5173',
    });
    const studyService = createStudyService({ pool, clock, economyService, reminderService });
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
      economyService,
      studyService,
      jwtVerifier,
      clock,
    });

    return { app, clock, economyService, studyService, userService };
  }

  async function createStudent(
    app: ReturnType<typeof createApp>,
    email: string,
    displayName: string,
    timezone: string,
    password = 'password123',
  ): Promise<{ cookie: string; userId: string }> {
    const signUpRes = await request(app).post('/api/auth/sign-up').send({ email, password });
    expect(signUpRes.status).toBe(201);
    const cookie = getAccessCookie(signUpRes);

    const setupRes = await request(app)
      .post('/api/profile/setup')
      .set('Cookie', cookie)
      .send({ displayName, timezone });
    expect(setupRes.status).toBe(200);

    return { cookie, userId: setupRes.body.id as string };
  }

  async function signInFreshCookie(
    app: ReturnType<typeof createApp>,
    email: string,
    password = 'password123',
  ): Promise<string> {
    const res = await request(app).post('/api/auth/sign-in').send({ email, password });
    expect(res.status).toBe(200);
    return getAccessCookie(res);
  }

  async function advanceActiveWithHeartbeats(
    app: ReturnType<typeof createApp>,
    clock: FixedClock,
    email: string,
    initialCookie: string,
    totalMinutes: number,
  ): Promise<string> {
    let cookie = initialCookie;
    let remaining = totalMinutes;
    let elapsedSinceSignIn = 0;
    while (remaining > 2) {
      clock.advanceMinutes(2);
      remaining -= 2;
      elapsedSinceSignIn += 2;
      if (elapsedSinceSignIn >= 48) {
        cookie = await signInFreshCookie(app, email);
        elapsedSinceSignIn = 0;
      }
      const hb = await request(app)
        .post('/api/study/sessions/current/heartbeat')
        .set('Cookie', cookie)
        .send({});
      expect(hb.status).toBe(200);
    }
    if (remaining > 0) {
      clock.advanceMinutes(remaining);
    }
    return cookie;
  }

  it('45 minutes in a Day gives 15 Coins and 7 Points across pauses (30m -> 10C/5P, 45m -> diff 5C/2P), and stop closing zero segments makes no Economy call (FR-006, BR-015, AC-006)', async () => {
    const clock = new FixedClock('2026-11-28T09:00:00.000Z');
    const onPointsChanged = vi.fn<PointsChangedHandler>();
    const { app, economyService } = await buildRealApp(clock, onPointsChanged);
    const { cookie: initCookie, userId } = await createStudent(
      app,
      'fortyfive@example.com',
      'FortyFiveStu',
      'UTC',
    );

    const started = await request(app)
      .post('/api/study/sessions')
      .set('Cookie', initCookie)
      .send({});
    expect(started.status).toBe(201);
    const sessionId = started.body.session.id as string;

    // Study 30 minutes and pause -> 10 Coins, 5 Points
    let cookie = await advanceActiveWithHeartbeats(app, clock, 'fortyfive@example.com', initCookie, 30);
    const pause1 = await request(app)
      .post('/api/study/sessions/current/pause')
      .set('Cookie', cookie)
      .send({});
    expect(pause1.status).toBe(200);
    expect(pause1.body.payments).toEqual([
      { localDate: '2026-11-28', coinsEarned: 10, pointsEarned: 5 },
    ]);
    expect(onPointsChanged).toHaveBeenCalledTimes(1);

    const wallet1 = await request(app).get('/api/wallet').set('Cookie', cookie);
    expect(wallet1.status).toBe(200);
    expect(wallet1.body).toEqual({ points: 5, stakedPoints: 0, totalPoints: 5, coins: 10 });

    // Resume and study 15 more minutes (45 total) and pause -> only difference: 5 Coins, 2 Points
    await request(app)
      .post('/api/study/sessions/current/resume')
      .set('Cookie', cookie)
      .send({})
      .expect(200);
    cookie = await advanceActiveWithHeartbeats(app, clock, 'fortyfive@example.com', cookie, 15);
    const pause2 = await request(app)
      .post('/api/study/sessions/current/pause')
      .set('Cookie', cookie)
      .send({});
    expect(pause2.status).toBe(200);
    expect(pause2.body.payments).toEqual([
      { localDate: '2026-11-28', coinsEarned: 5, pointsEarned: 2 },
    ]);
    expect(onPointsChanged).toHaveBeenCalledTimes(2);

    const wallet2 = await request(app).get('/api/wallet').set('Cookie', cookie);
    expect(wallet2.body).toEqual({ points: 7, stakedPoints: 0, totalPoints: 7, coins: 15 });

    // Stop while already PAUSED closes zero segments -> makes ZERO Economy calls
    const awardCountBeforeStop = economyService.awardCalls.length;
    expect(awardCountBeforeStop).toBe(2);
    clock.advanceMinutes(5);
    const stopped = await request(app)
      .post('/api/study/sessions/current/stop')
      .set('Cookie', cookie)
      .send({});
    expect(stopped.status).toBe(200);
    expect(stopped.body.session.state).toBe('STOPPED');
    expect(stopped.body.payments).toEqual([]);
    expect(economyService.awardCalls.length).toBe(awardCountBeforeStop);

    // Verify study_payments rows hold day_minutes_total and cumulative totals
    const paymentRows = await pool.query<{
      event_no: number;
      local_date: string;
      day_minutes_total: number;
      coins_paid: number;
      points_paid: number;
    }>(
      `SELECT event_no, to_char(local_date, 'YYYY-MM-DD') AS local_date,
              day_minutes_total, coins_paid, points_paid
       FROM study_payments
       WHERE session_id = $1
       ORDER BY event_no ASC`,
      [sessionId],
    );
    expect(paymentRows.rows).toEqual([
      { event_no: 1, local_date: '2026-11-28', day_minutes_total: 30, coins_paid: 10, points_paid: 5 },
      { event_no: 2, local_date: '2026-11-28', day_minutes_total: 45, coins_paid: 15, points_paid: 7 },
    ]);

    // Verify ledger rows have exact ADR-002 keys and ref metadata
    const ledgerRows = await pool.query<{
      kind: string;
      points_delta: number;
      coins_delta: number;
      award_key: string;
      ref_type: string;
      ref_id: string;
    }>(
      `SELECT kind, points_delta, coins_delta, award_key, ref_type, ref_id
       FROM economy_transactions
       WHERE user_id = $1
       ORDER BY created_at ASC, award_key ASC`,
      [userId],
    );
    expect(ledgerRows.rows).toEqual([
      {
        kind: 'AWARD',
        points_delta: 5,
        coins_delta: 10,
        award_key: buildStudyAwardKey(userId, sessionId, 1, '2026-11-28'),
        ref_type: 'STUDY',
        ref_id: sessionId,
      },
      {
        kind: 'AWARD',
        points_delta: 2,
        coins_delta: 5,
        award_key: buildStudyAwardKey(userId, sessionId, 2, '2026-11-28'),
        ref_type: 'STUDY',
        ref_id: sessionId,
      },
    ]);

    await assertLedgerReconciles(pool, userId);
  });

  it('rounding: 2 minutes pays nothing (no Economy call / no ledger row), 3 minutes pays 1 Coin and 0 Points, 6 minutes pays total 2 Coins and 1 Point (BR-015, AC-006)', async () => {
    const clock = new FixedClock('2026-11-28T10:00:00.000Z');
    const onPointsChanged = vi.fn<PointsChangedHandler>();
    const { app, economyService } = await buildRealApp(clock, onPointsChanged);
    const { cookie, userId } = await createStudent(app, 'round@example.com', 'RoundStu', 'UTC');

    await request(app).post('/api/study/sessions').set('Cookie', cookie).send({}).expect(201);

    // 2 minutes -> 0 Coins, 0 Points -> NO EconomyService.award call, NO ledger row
    clock.advanceMinutes(2);
    const pause2m = await request(app)
      .post('/api/study/sessions/current/pause')
      .set('Cookie', cookie)
      .send({});
    expect(pause2m.status).toBe(200);
    expect(pause2m.body.todayMinutes).toBe(2);
    expect(pause2m.body.payments).toEqual([]);
    expect(economyService.awardCalls).toHaveLength(0);
    expect(onPointsChanged).not.toHaveBeenCalled();

    const ledgerAfter2m = await pool.query(
      `SELECT id FROM economy_transactions WHERE user_id = $1`,
      [userId],
    );
    expect(ledgerAfter2m.rows).toHaveLength(0);

    // Repeating pause after a zero-diff pause still pays nothing
    const repeatPause2m = await request(app)
      .post('/api/study/sessions/current/pause')
      .set('Cookie', cookie)
      .send({});
    expect(repeatPause2m.status).toBe(409);
    expect(economyService.awardCalls).toHaveLength(0);

    // Resume and study 1 more minute (3m total) -> 1 Coin, 0 Points (no PointsChanged)
    await request(app)
      .post('/api/study/sessions/current/resume')
      .set('Cookie', cookie)
      .send({})
      .expect(200);
    clock.advanceMinutes(1);
    const pause3m = await request(app)
      .post('/api/study/sessions/current/pause')
      .set('Cookie', cookie)
      .send({});
    expect(pause3m.status).toBe(200);
    expect(pause3m.body.todayMinutes).toBe(3);
    expect(pause3m.body.payments).toEqual([
      { localDate: '2026-11-28', coinsEarned: 1, pointsEarned: 0 },
    ]);
    expect(economyService.awardCalls).toHaveLength(1);
    expect(onPointsChanged).not.toHaveBeenCalled();

    const wallet3m = await request(app).get('/api/wallet').set('Cookie', cookie);
    expect(wallet3m.body).toEqual({ points: 0, stakedPoints: 0, totalPoints: 0, coins: 1 });

    // Resume and study 3 more minutes (6m total) -> diff 1 Coin, 1 Point (total 2C, 1P)
    await request(app)
      .post('/api/study/sessions/current/resume')
      .set('Cookie', cookie)
      .send({})
      .expect(200);
    await advanceActiveWithHeartbeats(app, clock, 'round@example.com', cookie, 3);
    const stop6m = await request(app)
      .post('/api/study/sessions/current/stop')
      .set('Cookie', cookie)
      .send({});
    expect(stop6m.status).toBe(200);
    expect(stop6m.body.todayMinutes).toBe(6);
    expect(stop6m.body.payments).toEqual([
      { localDate: '2026-11-28', coinsEarned: 1, pointsEarned: 1 },
    ]);
    expect(economyService.awardCalls).toHaveLength(2);
    expect(onPointsChanged).toHaveBeenCalledTimes(1);

    const wallet6m = await request(app).get('/api/wallet').set('Cookie', cookie);
    expect(wallet6m.body).toEqual({ points: 1, stakedPoints: 0, totalPoints: 1, coins: 2 });

    await assertLedgerReconciles(pool, userId);
  });

  it('repeated pause or stop requests pay nothing more (BR-013, BR-015, ADR-002)', async () => {
    const clock = new FixedClock('2026-11-28T10:00:00.000Z');
    const { app, economyService } = await buildRealApp(clock);
    const { cookie, userId } = await createStudent(app, 'rep@example.com', 'RepeatStudy', 'UTC');

    await request(app).post('/api/study/sessions').set('Cookie', cookie).send({}).expect(201);
    await advanceActiveWithHeartbeats(app, clock, 'rep@example.com', cookie, 12);

    const firstPause = await request(app)
      .post('/api/study/sessions/current/pause')
      .set('Cookie', cookie)
      .send({});
    expect(firstPause.status).toBe(200);
    expect(firstPause.body.payments).toEqual([
      { localDate: '2026-11-28', coinsEarned: 4, pointsEarned: 2 },
    ]);

    const secondPause = await request(app)
      .post('/api/study/sessions/current/pause')
      .set('Cookie', cookie)
      .send({});
    expect(secondPause.status).toBe(409);
    expect(secondPause.body.code).toBe('SESSION_STATE_INVALID');
    expect(economyService.awardCalls).toHaveLength(1);

    // Resume, study 6m, stop twice
    await request(app)
      .post('/api/study/sessions/current/resume')
      .set('Cookie', cookie)
      .send({})
      .expect(200);
    await advanceActiveWithHeartbeats(app, clock, 'rep@example.com', cookie, 6);

    const firstStop = await request(app)
      .post('/api/study/sessions/current/stop')
      .set('Cookie', cookie)
      .send({});
    expect(firstStop.status).toBe(200);
    expect(firstStop.body.payments).toEqual([
      { localDate: '2026-11-28', coinsEarned: 2, pointsEarned: 1 },
    ]);

    const secondStop = await request(app)
      .post('/api/study/sessions/current/stop')
      .set('Cookie', cookie)
      .send({});
    expect(secondStop.status).toBe(404);
    expect(secondStop.body.code).toBe('SESSION_NOT_FOUND');
    expect(economyService.awardCalls).toHaveLength(2);

    const wallet = await request(app).get('/api/wallet').set('Cookie', cookie);
    expect(wallet.body).toEqual({ points: 3, stakedPoints: 0, totalPoints: 3, coins: 6 });

    await assertLedgerReconciles(pool, userId);
  });

  it('stop across local midnight makes two awards with two distinct keys, each computed from its own Day total (BR-005, BR-015, AC-022, ADR-002)', async () => {
    // 2026-11-26 22:00 Asia/Karachi (UTC+5) = 2026-11-26T17:00:00Z
    const clock = new FixedClock('2026-11-26T17:00:00.000Z');
    const { app } = await buildRealApp(clock);
    const { cookie: initCookie, userId } = await createStudent(
      app,
      'midpay@example.com',
      'MidnightPay',
      'Asia/Karachi',
    );

    // Earlier session on 2026-11-26: 9 minutes -> 3 Coins, 1 Point
    await request(app).post('/api/study/sessions').set('Cookie', initCookie).send({}).expect(201);
    let cookie = await advanceActiveWithHeartbeats(app, clock, 'midpay@example.com', initCookie, 9);
    const s1Stop = await request(app)
      .post('/api/study/sessions/current/stop')
      .set('Cookie', cookie)
      .send({});
    expect(s1Stop.status).toBe(200);
    expect(s1Stop.body.payments).toEqual([
      { localDate: '2026-11-26', coinsEarned: 3, pointsEarned: 1 },
    ]);

    // Start session 2 at 23:30 PKT (2026-11-26T18:30:00Z) and run 50m to 00:20 PKT (2026-11-27)
    clock.set('2026-11-26T18:30:00.000Z');
    cookie = await signInFreshCookie(app, 'midpay@example.com');
    const s2Start = await request(app)
      .post('/api/study/sessions')
      .set('Cookie', cookie)
      .send({});
    expect(s2Start.status).toBe(201);
    const s2Id = s2Start.body.session.id as string;

    cookie = await advanceActiveWithHeartbeats(app, clock, 'midpay@example.com', cookie, 50);
    const s2Stop = await request(app)
      .post('/api/study/sessions/current/stop')
      .set('Cookie', cookie)
      .send({});
    expect(s2Stop.status).toBe(200);
    // Day 2026-11-26 total: 9 + 30 = 39m -> worth 13C/6P, already paid 3C/1P -> diff 10C/5P
    // Day 2026-11-27 total: 20m -> worth 6C/3P, already paid 0/0 -> diff 6C/3P
    expect(s2Stop.body.payments).toEqual([
      { localDate: '2026-11-26', coinsEarned: 10, pointsEarned: 5 },
      { localDate: '2026-11-27', coinsEarned: 6, pointsEarned: 3 },
    ]);

    // Verify two distinct award keys for session 2 (one per local Day)
    const s2Ledger = await pool.query<{
      award_key: string;
      coins_delta: number;
      points_delta: number;
    }>(
      `SELECT award_key, coins_delta, points_delta
       FROM economy_transactions
       WHERE user_id = $1 AND ref_id = $2
       ORDER BY award_key ASC`,
      [userId, s2Id],
    );
    expect(s2Ledger.rows).toEqual([
      {
        award_key: buildStudyAwardKey(userId, s2Id, 2, '2026-11-26'),
        coins_delta: 10,
        points_delta: 5,
      },
      {
        award_key: buildStudyAwardKey(userId, s2Id, 2, '2026-11-27'),
        coins_delta: 6,
        points_delta: 3,
      },
    ]);

    const s2Payments = await pool.query<{
      local_date: string;
      event_no: number;
      day_minutes_total: number;
      coins_paid: number;
      points_paid: number;
    }>(
      `SELECT to_char(local_date, 'YYYY-MM-DD') AS local_date,
              event_no, day_minutes_total, coins_paid, points_paid
       FROM study_payments
       WHERE session_id = $1
       ORDER BY local_date ASC`,
      [s2Id],
    );
    expect(s2Payments.rows).toEqual([
      { local_date: '2026-11-26', event_no: 2, day_minutes_total: 39, coins_paid: 13, points_paid: 6 },
      { local_date: '2026-11-27', event_no: 2, day_minutes_total: 20, coins_paid: 6, points_paid: 3 },
    ]);

    const wallet = await request(app).get('/api/wallet').set('Cookie', cookie);
    expect(wallet.body).toEqual({ points: 9, stakedPoints: 0, totalPoints: 9, coins: 19 });

    await assertLedgerReconciles(pool, userId);
  });

  it('two sessions in the same Day pay for the Day total, not each session separately (BR-015, AC-006)', async () => {
    const clock = new FixedClock('2026-11-28T09:00:00.000Z');
    const { app } = await buildRealApp(clock);
    const { cookie, userId } = await createStudent(app, 'twosess@example.com', 'TwoSessions', 'UTC');

    // Session 1: 4 minutes -> floor(4/3)=1C, floor(4/6)=0P
    await request(app).post('/api/study/sessions').set('Cookie', cookie).send({}).expect(201);
    await advanceActiveWithHeartbeats(app, clock, 'twosess@example.com', cookie, 4);
    const stop1 = await request(app)
      .post('/api/study/sessions/current/stop')
      .set('Cookie', cookie)
      .send({});
    expect(stop1.status).toBe(200);
    expect(stop1.body.payments).toEqual([
      { localDate: '2026-11-28', coinsEarned: 1, pointsEarned: 0 },
    ]);

    // Session 2 same Day: 4 minutes -> Day total 8m -> floor(8/3)=2C, floor(8/6)=1P -> diff 1C, 1P
    clock.advanceMinutes(10);
    await request(app).post('/api/study/sessions').set('Cookie', cookie).send({}).expect(201);
    await advanceActiveWithHeartbeats(app, clock, 'twosess@example.com', cookie, 4);
    const stop2 = await request(app)
      .post('/api/study/sessions/current/stop')
      .set('Cookie', cookie)
      .send({});
    expect(stop2.status).toBe(200);
    expect(stop2.body.payments).toEqual([
      { localDate: '2026-11-28', coinsEarned: 1, pointsEarned: 1 },
    ]);

    const wallet = await request(app).get('/api/wallet').set('Cookie', cookie);
    expect(wallet.body).toEqual({ points: 1, stakedPoints: 0, totalPoints: 1, coins: 2 });

    await assertLedgerReconciles(pool, userId);
  });

  it('timezone change after recording does not move minutes between Days or change what is paid (BR-005, ADR-003)', async () => {
    // 2026-11-26 23:00 Asia/Karachi = 2026-11-26T18:00:00Z
    const clock = new FixedClock('2026-11-26T18:00:00.000Z');
    const { app } = await buildRealApp(clock);
    const { cookie: initCookie, userId } = await createStudent(
      app,
      'tzpay@example.com',
      'TzPayStu',
      'Asia/Karachi',
    );

    // Session 1: 30m on 2026-11-26 PKT -> 10C, 5P
    await request(app).post('/api/study/sessions').set('Cookie', initCookie).send({}).expect(201);
    let cookie = await advanceActiveWithHeartbeats(app, clock, 'tzpay@example.com', initCookie, 30);
    await request(app)
      .post('/api/study/sessions/current/stop')
      .set('Cookie', cookie)
      .send({})
      .expect(200);

    // Session 2: 15m on 2026-11-27 PKT (2026-11-26T20:00:00Z = 01:00 PKT on Nov 27) -> 5C, 2P
    clock.set('2026-11-26T20:00:00.000Z');
    cookie = await signInFreshCookie(app, 'tzpay@example.com');
    await request(app).post('/api/study/sessions').set('Cookie', cookie).send({}).expect(201);
    cookie = await advanceActiveWithHeartbeats(app, clock, 'tzpay@example.com', cookie, 15);
    await request(app)
      .post('/api/study/sessions/current/stop')
      .set('Cookie', cookie)
      .send({})
      .expect(200);

    // Change timezone to America/New_York (where 20:15Z is still 2026-11-26 15:15 EST)
    const tzRes = await request(app)
      .patch('/api/profile/timezone')
      .set('Cookie', cookie)
      .send({ timezone: 'America/New_York' });
    expect(tzRes.status).toBe(200);

    // Recorded segments keep their original local_date values
    const segsBefore = await pool.query<{ local_date: string; minutes: number }>(
      `SELECT to_char(local_date, 'YYYY-MM-DD') AS local_date, minutes
       FROM study_segments
       WHERE user_id = $1
       ORDER BY started_at ASC`,
      [userId],
    );
    expect(segsBefore.rows).toEqual([
      { local_date: '2026-11-26', minutes: 30 },
      { local_date: '2026-11-27', minutes: 15 },
    ]);

    // Study 6m in America/New_York (local_date = 2026-11-26):
    // 2026-11-26 total becomes 36m (12C/6P vs already-paid 10C/5P -> diff 2C/1P); 2026-11-27 untouched
    await request(app).post('/api/study/sessions').set('Cookie', cookie).send({}).expect(201);
    cookie = await advanceActiveWithHeartbeats(app, clock, 'tzpay@example.com', cookie, 6);
    const stopAfterTz = await request(app)
      .post('/api/study/sessions/current/stop')
      .set('Cookie', cookie)
      .send({});
    expect(stopAfterTz.status).toBe(200);
    expect(stopAfterTz.body.payments).toEqual([
      { localDate: '2026-11-26', coinsEarned: 2, pointsEarned: 1 },
    ]);

    const wallet = await request(app).get('/api/wallet').set('Cookie', cookie);
    expect(wallet.body).toEqual({ points: 8, stakedPoints: 0, totalPoints: 8, coins: 17 });

    await assertLedgerReconciles(pool, userId);
  });

  it('interrupted session is paid up to last heartbeat once on next open or start; 180m timeout pays 60 Coins and 30 Points via finalizeTimedOut() (BR-019, NFR-003, AC-014, AC-022)', async () => {
    const clock = new FixedClock('2026-11-28T08:00:00.000Z');
    const { app, economyService, studyService } = await buildRealApp(clock);
    const stuInt = await createStudent(app, 'intpay@example.com', 'IntPayStu', 'UTC');

    // Case 1: Interrupted session paid once on next GET /api/study/sessions/current
    await request(app).post('/api/study/sessions').set('Cookie', stuInt.cookie).send({}).expect(201);
    let cInt = await advanceActiveWithHeartbeats(app, clock, 'intpay@example.com', stuInt.cookie, 18);
    // Record final heartbeat at 18m (08:18Z)
    await request(app)
      .post('/api/study/sessions/current/heartbeat')
      .set('Cookie', cInt)
      .send({})
      .expect(200);

    // Advance 4 minutes without heartbeat -> interrupted at 18m (6C, 3P)
    clock.advanceMinutes(4);
    const onOpen = await request(app)
      .get('/api/study/sessions/current')
      .set('Cookie', cInt);
    expect(onOpen.status).toBe(200);
    expect(onOpen.body.session).toBeNull();
    expect(onOpen.body.interruptedNotice.countedMinutes).toBe(18);
    expect(onOpen.body.payments).toEqual([
      { localDate: '2026-11-28', coinsEarned: 6, pointsEarned: 3 },
    ]);
    expect(economyService.awardCalls).toHaveLength(1);

    // Second open pays nothing more
    const secondOpen = await request(app)
      .get('/api/study/sessions/current')
      .set('Cookie', cInt);
    expect(secondOpen.status).toBe(200);
    expect(secondOpen.body.payments).toBeUndefined();
    expect(economyService.awardCalls).toHaveLength(1);

    // Case 2: Interrupted session paid when starting a new session (9m -> Day total 27m -> diff 3C, 1P)
    await request(app).post('/api/study/sessions').set('Cookie', cInt).send({}).expect(201);
    cInt = await advanceActiveWithHeartbeats(app, clock, 'intpay@example.com', cInt, 9);
    await request(app)
      .post('/api/study/sessions/current/heartbeat')
      .set('Cookie', cInt)
      .send({})
      .expect(200);
    clock.advanceMinutes(5);
    const startAfterInt = await request(app)
      .post('/api/study/sessions')
      .set('Cookie', cInt)
      .send({});
    expect(startAfterInt.status).toBe(201);
    expect(startAfterInt.body.payments).toEqual([
      { localDate: '2026-11-28', coinsEarned: 3, pointsEarned: 1 },
    ]);
    await request(app)
      .post('/api/study/sessions/current/stop')
      .set('Cookie', cInt)
      .send({})
      .expect(200);

    const intWallet = await request(app).get('/api/wallet').set('Cookie', cInt);
    expect(intWallet.body).toEqual({ points: 4, stakedPoints: 0, totalPoints: 4, coins: 9 });
    await assertLedgerReconciles(pool, stuInt.userId);

    // Case 3: 180-minute confirmation timeout pays 180m (60 Coins, 30 Points) via finalizeTimedOut()
    clock.set('2026-11-28T10:00:00.000Z');
    const stuTo = await createStudent(app, 'topay@example.com', 'TimeoutPay', 'UTC');
    await request(app).post('/api/study/sessions').set('Cookie', stuTo.cookie).send({}).expect(201);

    // Heartbeats every 2 minutes up to 184m so session is timed out (not interrupted) at 185m
    let cTo = await advanceActiveWithHeartbeats(app, clock, 'topay@example.com', stuTo.cookie, 184);
    await request(app)
      .post('/api/study/sessions/current/heartbeat')
      .set('Cookie', cTo)
      .send({})
      .expect(200);
    clock.advanceMinutes(1); // 185m -> 13:05:00Z

    const callsBeforeFinalize = economyService.awardCalls.length;
    const finalized = await studyService.finalizeTimedOut();
    expect(finalized.finalizedCount).toBe(1);
    expect(economyService.awardCalls.length).toBe(callsBeforeFinalize + 1);

    // Repeating finalizeTimedOut() does nothing and pays nothing
    const finalizedAgain = await studyService.finalizeTimedOut();
    expect(finalizedAgain.finalizedCount).toBe(0);
    expect(economyService.awardCalls.length).toBe(callsBeforeFinalize + 1);

    cTo = await signInFreshCookie(app, 'topay@example.com');
    const toWallet = await request(app).get('/api/wallet').set('Cookie', cTo);
    expect(toWallet.body).toEqual({ points: 30, stakedPoints: 0, totalPoints: 30, coins: 60 });
    await assertLedgerReconciles(pool, stuTo.userId);
  });

  it('a timed-out session already finalised lazily (via late confirm or GET) is not paid again by finalizeTimedOut() (NFR-003, ADR-003)', async () => {
    const clock = new FixedClock('2026-11-28T08:00:00.000Z');
    const { app, economyService, studyService } = await buildRealApp(clock);
    const stuConfirm = await createStudent(app, 'lazyconfirm@example.com', 'LazyConfirm', 'UTC');
    const stuGet = await createStudent(app, 'lazyget@example.com', 'LazyGet', 'UTC');

    await request(app).post('/api/study/sessions').set('Cookie', stuConfirm.cookie).send({}).expect(201);
    await request(app).post('/api/study/sessions').set('Cookie', stuGet.cookie).send({}).expect(201);

    // Keep heartbeats alive for both up to 184m
    let cConfirm = stuConfirm.cookie;
    let cGet = stuGet.cookie;
    for (let m = 2; m <= 184; m += 2) {
      clock.set(new Date(Date.parse('2026-11-28T08:00:00.000Z') + m * 60_000));
      if (m % 48 === 0) {
        cConfirm = await signInFreshCookie(app, 'lazyconfirm@example.com');
        cGet = await signInFreshCookie(app, 'lazyget@example.com');
      }
      await request(app).post('/api/study/sessions/current/heartbeat').set('Cookie', cConfirm).send({}).expect(200);
      await request(app).post('/api/study/sessions/current/heartbeat').set('Cookie', cGet).send({}).expect(200);
    }

    // Advance to 185m (11:05:00Z)
    clock.set('2026-11-28T11:05:00.000Z');

    // Student 1 triggers lazy finalisation via late confirm -> 409 CONFIRMATION_TOO_LATE, paid 60C/30P
    const lateConfirm = await request(app)
      .post('/api/study/sessions/current/confirm')
      .set('Cookie', cConfirm)
      .send({});
    expect(lateConfirm.status).toBe(409);
    expect(lateConfirm.body.code).toBe('CONFIRMATION_TOO_LATE');

    // Student 2 triggers lazy finalisation via GET -> 200, paid 60C/30P
    const lazyGet = await request(app)
      .get('/api/study/sessions/current')
      .set('Cookie', cGet);
    expect(lazyGet.status).toBe(200);
    expect(lazyGet.body.session).toBeNull();
    expect(lazyGet.body.payments).toEqual([
      { localDate: '2026-11-28', coinsEarned: 60, pointsEarned: 30 },
    ]);

    expect(economyService.awardCalls).toHaveLength(2);

    // Now run finalizeTimedOut(): must find 0 sessions and make 0 additional Economy calls
    const schedResult = await studyService.finalizeTimedOut();
    expect(schedResult.finalizedCount).toBe(0);
    expect(economyService.awardCalls).toHaveLength(2);

    const wConfirm = await request(app).get('/api/wallet').set('Cookie', cConfirm);
    const wGet = await request(app).get('/api/wallet').set('Cookie', cGet);
    expect(wConfirm.body).toEqual({ points: 30, stakedPoints: 0, totalPoints: 30, coins: 60 });
    expect(wGet.body).toEqual({ points: 30, stakedPoints: 0, totalPoints: 30, coins: 60 });

    await assertLedgerReconciles(pool, stuConfirm.userId);
    await assertLedgerReconciles(pool, stuGet.userId);
  });

  it('a PAUSED session closed on a later local Day pays no extra minutes and makes no Economy call (BR-019, ADR-003)', async () => {
    // 2026-11-26 23:40 Asia/Karachi = 18:40Z
    const clock = new FixedClock('2026-11-26T18:40:00.000Z');
    const { app, economyService } = await buildRealApp(clock);
    const stuA = await createStudent(app, 'dayend-a@example.com', 'DayEndA', 'Asia/Karachi');
    const stuB = await createStudent(app, 'dayend-b@example.com', 'DayEndB', 'Asia/Karachi');

    await request(app).post('/api/study/sessions').set('Cookie', stuA.cookie).send({}).expect(201);
    await request(app).post('/api/study/sessions').set('Cookie', stuB.cookie).send({}).expect(201);

    // Study 15m and pause both at 23:55 PKT -> each paid 5C, 2P
    for (let m = 2; m <= 14; m += 2) {
      clock.advanceMinutes(2);
      await request(app).post('/api/study/sessions/current/heartbeat').set('Cookie', stuA.cookie).send({}).expect(200);
      await request(app).post('/api/study/sessions/current/heartbeat').set('Cookie', stuB.cookie).send({}).expect(200);
    }
    clock.advanceMinutes(1);
    await request(app).post('/api/study/sessions/current/pause').set('Cookie', stuA.cookie).send({}).expect(200);
    await request(app).post('/api/study/sessions/current/pause').set('Cookie', stuB.cookie).send({}).expect(200);
    expect(economyService.awardCalls).toHaveLength(2);

    // Cross local midnight into 2026-11-27 00:05 PKT (19:05Z)
    clock.set('2026-11-26T19:05:00.000Z');

    // Student A closes via resume -> 409 SESSION_DAY_ENDED, ZERO new Economy calls
    const resumeA = await request(app)
      .post('/api/study/sessions/current/resume')
      .set('Cookie', stuA.cookie)
      .send({});
    expect(resumeA.status).toBe(409);
    expect(resumeA.body.code).toBe('SESSION_DAY_ENDED');

    // Student B closes via GET -> 200 with dayEndedNotice, ZERO new Economy calls
    const getB = await request(app)
      .get('/api/study/sessions/current')
      .set('Cookie', stuB.cookie);
    expect(getB.status).toBe(200);
    expect(getB.body.session).toBeNull();
    expect(getB.body.dayEndedNotice).not.toBeNull();
    expect(getB.body.payments).toBeUndefined();

    expect(economyService.awardCalls).toHaveLength(2);

    const wA = await request(app).get('/api/wallet').set('Cookie', stuA.cookie);
    const wB = await request(app).get('/api/wallet').set('Cookie', stuB.cookie);
    expect(wA.body).toEqual({ points: 2, stakedPoints: 0, totalPoints: 2, coins: 5 });
    expect(wB.body).toEqual({ points: 2, stakedPoints: 0, totalPoints: 2, coins: 5 });

    await assertLedgerReconciles(pool, stuA.userId);
    await assertLedgerReconciles(pool, stuB.userId);
  });

  it('two simultaneous pause or stop requests for the same session pay once (BR-013, ADR-002, ADR-003)', async () => {
    const clock = new FixedClock('2026-11-28T10:00:00.000Z');
    const { app, economyService } = await buildRealApp(clock);
    const { cookie, userId } = await createStudent(app, 'conc@example.com', 'ConcStudy', 'UTC');

    await request(app).post('/api/study/sessions').set('Cookie', cookie).send({}).expect(201);
    await advanceActiveWithHeartbeats(app, clock, 'conc@example.com', cookie, 12);

    // Simultaneous pause -> one 200, one 409, paid once (4C, 2P)
    const [p1, p2] = await Promise.all([
      request(app).post('/api/study/sessions/current/pause').set('Cookie', cookie).send({}),
      request(app).post('/api/study/sessions/current/pause').set('Cookie', cookie).send({}),
    ]);
    expect([p1.status, p2.status].sort((a, b) => a - b)).toEqual([200, 409]);
    expect(economyService.awardCalls).toHaveLength(1);

    // Resume, study 12m, simultaneous stop -> one 200, one 404, paid once more (diff 4C, 2P -> total 8C, 4P)
    await request(app).post('/api/study/sessions/current/resume').set('Cookie', cookie).send({}).expect(200);
    await advanceActiveWithHeartbeats(app, clock, 'conc@example.com', cookie, 12);

    const [s1, s2] = await Promise.all([
      request(app).post('/api/study/sessions/current/stop').set('Cookie', cookie).send({}),
      request(app).post('/api/study/sessions/current/stop').set('Cookie', cookie).send({}),
    ]);
    expect([s1.status, s2.status].sort((a, b) => a - b)).toEqual([200, 404]);
    expect(economyService.awardCalls).toHaveLength(2);

    const wallet = await request(app).get('/api/wallet').set('Cookie', cookie);
    expect(wallet.body).toEqual({ points: 4, stakedPoints: 0, totalPoints: 4, coins: 8 });

    await assertLedgerReconciles(pool, userId);
  });

  it('a failing EconomyService.award rolls back the whole pause or stop cleanly (ADR-001, ADR-002)', async () => {
    const clock = new FixedClock('2026-11-28T10:00:00.000Z');
    const onPointsChanged = vi.fn<PointsChangedHandler>();
    const { app, economyService } = await buildRealApp(clock, onPointsChanged);
    const { cookie, userId } = await createStudent(app, 'rb@example.com', 'RollbackStudy', 'UTC');

    const started = await request(app).post('/api/study/sessions').set('Cookie', cookie).send({});
    expect(started.status).toBe(201);
    const sessionId = started.body.session.id as string;

    await advanceActiveWithHeartbeats(app, clock, 'rb@example.com', cookie, 15);

    // Fail award on pause -> whole pause rolls back
    economyService.failNextAwardWith = new Error('Simulated Economy failure on pause');
    const failedPause = await request(app)
      .post('/api/study/sessions/current/pause')
      .set('Cookie', cookie)
      .send({});
    expect(failedPause.status).toBe(500);
    expect(failedPause.body.code).toBe('INTERNAL_ERROR');
    expect(onPointsChanged).not.toHaveBeenCalled();

    const sessAfterPauseFail = await pool.query<{ state: string }>(
      `SELECT state FROM study_sessions WHERE id = $1`,
      [sessionId],
    );
    expect(sessAfterPauseFail.rows[0]?.state).toBe('ACTIVE');

    const segsAfterPauseFail = await pool.query<{ ended_at: Date | null; minutes: number | null }>(
      `SELECT ended_at, minutes FROM study_segments WHERE session_id = $1`,
      [sessionId],
    );
    expect(segsAfterPauseFail.rows).toEqual([{ ended_at: null, minutes: null }]);

    const paymentsAfterPauseFail = await pool.query(
      `SELECT id FROM study_payments WHERE user_id = $1`,
      [userId],
    );
    expect(paymentsAfterPauseFail.rows).toHaveLength(0);
    await assertLedgerReconciles(pool, userId);

    // Retry pause succeeds cleanly (15m -> 5C, 2P)
    const okPause = await request(app)
      .post('/api/study/sessions/current/pause')
      .set('Cookie', cookie)
      .send({});
    expect(okPause.status).toBe(200);
    expect(okPause.body.payments).toEqual([
      { localDate: '2026-11-28', coinsEarned: 5, pointsEarned: 2 },
    ]);
    expect(onPointsChanged).toHaveBeenCalledTimes(1);

    // Resume, study 15m, fail award on stop -> whole stop rolls back
    await request(app).post('/api/study/sessions/current/resume').set('Cookie', cookie).send({}).expect(200);
    await advanceActiveWithHeartbeats(app, clock, 'rb@example.com', cookie, 15);

    economyService.failNextAwardWith = new Error('Simulated Economy failure on stop');
    const failedStop = await request(app)
      .post('/api/study/sessions/current/stop')
      .set('Cookie', cookie)
      .send({});
    expect(failedStop.status).toBe(500);
    expect(failedStop.body.code).toBe('INTERNAL_ERROR');
    expect(onPointsChanged).toHaveBeenCalledTimes(1);

    const sessAfterStopFail = await pool.query<{ state: string; stopped_at: Date | null }>(
      `SELECT state, stopped_at FROM study_sessions WHERE id = $1`,
      [sessionId],
    );
    expect(sessAfterStopFail.rows[0]).toEqual({ state: 'ACTIVE', stopped_at: null });

    const openSegCount = await pool.query<{ c: number }>(
      `SELECT COUNT(*)::int AS c FROM study_segments WHERE session_id = $1 AND ended_at IS NULL`,
      [sessionId],
    );
    expect(openSegCount.rows[0]?.c).toBe(1);
    await assertLedgerReconciles(pool, userId);

    // Retry stop succeeds cleanly (30m total -> diff 5C, 3P -> total 10C, 5P)
    const okStop = await request(app)
      .post('/api/study/sessions/current/stop')
      .set('Cookie', cookie)
      .send({});
    expect(okStop.status).toBe(200);
    expect(okStop.body.payments).toEqual([
      { localDate: '2026-11-28', coinsEarned: 5, pointsEarned: 3 },
    ]);
    expect(onPointsChanged).toHaveBeenCalledTimes(2);

    const wallet = await request(app).get('/api/wallet').set('Cookie', cookie);
    expect(wallet.body).toEqual({ points: 5, stakedPoints: 0, totalPoints: 5, coins: 10 });
    await assertLedgerReconciles(pool, userId);
  });

  it("one Student's study never changes another Student's wallet (ADR-001, ADR-002)", async () => {
    const clock = new FixedClock('2026-11-28T10:00:00.000Z');
    const { app } = await buildRealApp(clock);
    const alice = await createStudent(app, 'alice-s6@example.com', 'AliceS6', 'UTC');
    const bob = await createStudent(app, 'bob-s6@example.com', 'BobS6', 'UTC');

    await request(app).post('/api/study/sessions').set('Cookie', alice.cookie).send({}).expect(201);
    await advanceActiveWithHeartbeats(app, clock, 'alice-s6@example.com', alice.cookie, 30);
    await request(app)
      .post('/api/study/sessions/current/stop')
      .set('Cookie', alice.cookie)
      .send({})
      .expect(200);

    // Bob's wallet is still 0/0 after Alice studied 30m
    const bobBefore = await request(app).get('/api/wallet').set('Cookie', bob.cookie);
    expect(bobBefore.body).toEqual({ points: 0, stakedPoints: 0, totalPoints: 0, coins: 0 });

    // Bob studies 9m and pauses -> 3C, 1P; Alice's wallet stays 10C, 5P
    await request(app).post('/api/study/sessions').set('Cookie', bob.cookie).send({}).expect(201);
    await advanceActiveWithHeartbeats(app, clock, 'bob-s6@example.com', bob.cookie, 9);
    await request(app)
      .post('/api/study/sessions/current/pause')
      .set('Cookie', bob.cookie)
      .send({})
      .expect(200);

    const aliceWallet = await request(app).get('/api/wallet').set('Cookie', alice.cookie);
    const bobWallet = await request(app).get('/api/wallet').set('Cookie', bob.cookie);
    expect(aliceWallet.body).toEqual({ points: 5, stakedPoints: 0, totalPoints: 5, coins: 10 });
    expect(bobWallet.body).toEqual({ points: 1, stakedPoints: 0, totalPoints: 1, coins: 3 });

    await assertLedgerReconciles(pool, alice.userId);
    await assertLedgerReconciles(pool, bob.userId);
  });
});
