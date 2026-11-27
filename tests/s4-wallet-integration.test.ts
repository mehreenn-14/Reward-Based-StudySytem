import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import request from 'supertest';
import { PgEconomyService, type PointsChangedHandler } from '../src/economy/index.js';
import { createApp } from '../src/presentation/app.js';
import { ACCESS_TOKEN_COOKIE } from '../src/presentation/middleware/cookies.js';
import { createLocalJoseJwtVerifier } from '../src/presentation/middleware/jwt-verifier.js';
import { NoopReminderService } from '../src/reminder/index.js';
import { FixedClock } from '../src/shared/clock.js';
import { createTaskService } from '../src/task/index.js';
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

describe('S4 Real-DB Integration: PgEconomyService, Task Awards, Wallet Backfill, and GET /api/wallet (FR-006, BR-013, BR-014, AC-006, ADR-001, ADR-002, ADR-004)', () => {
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
    clock = new FixedClock('2026-11-27T10:00:00.000Z'),
    onPointsChanged: PointsChangedHandler = () => undefined,
  ) {
    const authGateway = await FakeAuthGateway.create({ clock });
    const economyService = new PgEconomyService(pool, clock, onPointsChanged);
    const reminderService = new NoopReminderService();
    const userService = createUserService({
      pool,
      economyService,
      reminderService,
      authGateway,
      clock,
      appBaseUrl: 'http://localhost:5173',
    });
    const taskService = createTaskService({ pool, economyService, clock });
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
      taskService,
      jwtVerifier,
    });

    return { app, clock, authGateway, economyService, userService, taskService };
  }

  async function signUpAndSetup(
    app: ReturnType<typeof createApp>,
    email: string,
    displayName: string,
    timezone = 'UTC',
  ): Promise<{ cookie: string; userId: string }> {
    const signUpRes = await request(app)
      .post('/api/auth/sign-up')
      .send({ email, password: 'password123' });
    expect(signUpRes.status).toBe(201);
    const cookie = getAccessCookie(signUpRes);

    const setupRes = await request(app)
      .post('/api/profile/setup')
      .set('Cookie', cookie)
      .send({ displayName, timezone });
    expect(setupRes.status).toBe(200);

    return { cookie, userId: setupRes.body.id as string };
  }

  it('end-to-end: sign up, setup, complete HIGH/MEDIUM/LOW Tasks -> Points 15, Coins 60, 3 ledger rows, repeat changes nothing, ledger reconciles', async () => {
    const onPointsChanged = vi.fn<PointsChangedHandler>();
    const { app } = await buildRealApp(new FixedClock('2026-11-27T10:00:00.000Z'), onPointsChanged);
    const { cookie, userId } = await signUpAndSetup(app, 'e2e@example.com', 'E2EStudent', 'UTC');

    // Initial wallet balances are all zero
    const initialWallet = await request(app).get('/api/wallet').set('Cookie', cookie);
    expect(initialWallet.status).toBe(200);
    expect(initialWallet.body).toEqual({
      points: 0,
      stakedPoints: 0,
      totalPoints: 0,
      coins: 0,
    });

    // Create HIGH, MEDIUM, and LOW Tasks
    const highTask = await request(app)
      .post('/api/tasks')
      .set('Cookie', cookie)
      .send({ title: 'High priority study', targetDate: '2026-11-27', priority: 'HIGH' });
    const mediumTask = await request(app)
      .post('/api/tasks')
      .set('Cookie', cookie)
      .send({ title: 'Medium priority study', targetDate: '2026-11-27', priority: 'MEDIUM' });
    const lowTask = await request(app)
      .post('/api/tasks')
      .set('Cookie', cookie)
      .send({ title: 'Low priority study', targetDate: '2026-11-27', priority: 'LOW' });

    expect(highTask.status).toBe(201);
    expect(mediumTask.status).toBe(201);
    expect(lowTask.status).toBe(201);

    const highId = highTask.body.id as string;
    const mediumId = mediumTask.body.id as string;
    const lowId = lowTask.body.id as string;

    // Complete all three Tasks
    for (const taskId of [highId, mediumId, lowId]) {
      const completeRes = await request(app)
        .post(`/api/tasks/${taskId}/complete`)
        .set('Cookie', cookie)
        .send({});
      expect(completeRes.status).toBe(200);
      expect(completeRes.body.isCompleted).toBe(true);
      expect(completeRes.body.status).toBe('Completed');
    }

    expect(onPointsChanged).toHaveBeenCalledTimes(3);
    expect(onPointsChanged).toHaveBeenCalledWith({ userId });

    // GET /api/wallet reflects Points 15, Staked 0, Total 15, Coins 60
    const afterWallet = await request(app).get('/api/wallet').set('Cookie', cookie);
    expect(afterWallet.status).toBe(200);
    expect(afterWallet.body).toEqual({
      points: 15,
      stakedPoints: 0,
      totalPoints: 15,
      coins: 60,
    });

    // Direct PostgreSQL assertions on wallets
    const walletRows = await pool.query<{
      points_balance: number;
      reserved_points: number;
      total_points: number;
      coins_balance: number;
    }>(
      `SELECT points_balance, reserved_points, total_points, coins_balance
       FROM wallets WHERE user_id = $1`,
      [userId],
    );
    expect(walletRows.rows).toEqual([
      {
        points_balance: 15,
        reserved_points: 0,
        total_points: 15,
        coins_balance: 60,
      },
    ]);

    // Direct PostgreSQL assertions on economy_transactions
    const ledgerRows = await pool.query<{
      kind: string;
      points_delta: number;
      reserved_delta: number;
      coins_delta: number;
      award_key: string;
      ref_type: string;
      ref_id: string;
    }>(
      `SELECT kind, points_delta, reserved_delta, coins_delta, award_key, ref_type, ref_id
       FROM economy_transactions
       WHERE user_id = $1
       ORDER BY coins_delta DESC`,
      [userId],
    );
    expect(ledgerRows.rows).toEqual([
      {
        kind: 'AWARD',
        points_delta: 5,
        reserved_delta: 0,
        coins_delta: 30,
        award_key: `task:${userId}:${highId}`,
        ref_type: 'TASK',
        ref_id: highId,
      },
      {
        kind: 'AWARD',
        points_delta: 5,
        reserved_delta: 0,
        coins_delta: 20,
        award_key: `task:${userId}:${mediumId}`,
        ref_type: 'TASK',
        ref_id: mediumId,
      },
      {
        kind: 'AWARD',
        points_delta: 5,
        reserved_delta: 0,
        coins_delta: 10,
        award_key: `task:${userId}:${lowId}`,
        ref_type: 'TASK',
        ref_id: lowId,
      },
    ]);

    // Completing an already-completed Task again rejects with 409 and changes nothing
    onPointsChanged.mockClear();
    const repeatRes = await request(app)
      .post(`/api/tasks/${highId}/complete`)
      .set('Cookie', cookie)
      .send({});
    expect(repeatRes.status).toBe(409);
    expect(repeatRes.body.code).toBe('TASK_COMPLETED');
    expect(onPointsChanged).not.toHaveBeenCalled();

    const afterRepeatWallet = await request(app).get('/api/wallet').set('Cookie', cookie);
    expect(afterRepeatWallet.body).toEqual({
      points: 15,
      stakedPoints: 0,
      totalPoints: 15,
      coins: 60,
    });

    const ledgerCountAfterRepeat = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM economy_transactions WHERE user_id = $1`,
      [userId],
    );
    expect(Number(ledgerCountAfterRepeat.rows[0]!.count)).toBe(3);

    // Reconciliation invariant: SUM of ledger deltas equals wallet balances
    const sumRows = await pool.query<{ p: number; r: number; c: number }>(
      `SELECT COALESCE(SUM(points_delta), 0)::int AS p,
              COALESCE(SUM(reserved_delta), 0)::int AS r,
              COALESCE(SUM(coins_delta), 0)::int AS c
       FROM economy_transactions
       WHERE user_id = $1`,
      [userId],
    );
    expect(sumRows.rows[0]).toEqual({ p: 15, r: 0, c: 60 });
  });

  it('existing profile without a wallet gets one on its next authenticated request; a second request creates nothing new', async () => {
    const clock = new FixedClock('2026-11-27T10:00:00.000Z');
    const { app, authGateway } = await buildRealApp(clock);

    // Simulate a pre-S4 account: user_profiles row exists in PostgreSQL, but no wallets row exists
    const authSubject = 'pre-s4-subject-1';
    const email = 'legacy@example.com';
    const insertedProfile = await pool.query<{ id: string }>(
      `INSERT INTO user_profiles (auth_subject, email, display_name, user_timezone)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [authSubject, email, 'LegacyStu', 'UTC'],
    );
    const userId = insertedProfile.rows[0]!.id;

    const beforeWallets = await pool.query(`SELECT user_id FROM wallets WHERE user_id = $1`, [
      userId,
    ]);
    expect(beforeWallets.rows).toHaveLength(0);

    const token = await authGateway.mintToken({ sub: authSubject, email });
    const cookie = `${ACCESS_TOKEN_COOKIE}=${token}`;

    // First authenticated request provisions the missing wallet atomically
    const firstRes = await request(app).get('/api/wallet').set('Cookie', cookie);
    expect(firstRes.status).toBe(200);
    expect(firstRes.body).toEqual({
      points: 0,
      stakedPoints: 0,
      totalPoints: 0,
      coins: 0,
    });

    const walletsAfterFirst = await pool.query<{
      user_id: string;
      points_balance: number;
      coins_balance: number;
      last_reset_month: string;
    }>(
      `SELECT user_id, points_balance, coins_balance, last_reset_month::text AS last_reset_month
       FROM wallets WHERE user_id = $1`,
      [userId],
    );
    expect(walletsAfterFirst.rows).toEqual([
      {
        user_id: userId,
        points_balance: 0,
        coins_balance: 0,
        last_reset_month: '2026-11-01',
      },
    ]);

    // Earn some balances, then issue a second authenticated request: nothing new is created and balances remain
    const taskRes = await request(app)
      .post('/api/tasks')
      .set('Cookie', cookie)
      .send({ title: 'After backfill', targetDate: '2026-11-27', priority: 'HIGH' });
    expect(taskRes.status).toBe(201);
    await request(app)
      .post(`/api/tasks/${taskRes.body.id}/complete`)
      .set('Cookie', cookie)
      .send({})
      .expect(200);

    const secondMe = await request(app).get('/api/me').set('Cookie', cookie);
    expect(secondMe.status).toBe(200);
    expect(secondMe.body.id).toBe(userId);

    const secondWallet = await request(app).get('/api/wallet').set('Cookie', cookie);
    expect(secondWallet.status).toBe(200);
    expect(secondWallet.body).toEqual({
      points: 5,
      stakedPoints: 0,
      totalPoints: 5,
      coins: 30,
    });

    const totalWalletRows = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM wallets`,
    );
    expect(Number(totalWalletRows.rows[0]!.count)).toBe(1);
  });

  it('enforces auth, profile setup, Student isolation, and read-only behaviour on GET /api/wallet', async () => {
    const clock = new FixedClock('2026-11-27T10:00:00.000Z');
    const { app } = await buildRealApp(clock);

    // Unauthenticated -> 401 UNAUTHORIZED
    const unauth = await request(app).get('/api/wallet');
    expect(unauth.status).toBe(401);
    expect(unauth.body.code).toBe('UNAUTHORIZED');

    // Incomplete profile -> 409 PROFILE_INCOMPLETE
    const incompleteSignUp = await request(app)
      .post('/api/auth/sign-up')
      .send({ email: 'incomplete-w@example.com', password: 'password123' });
    expect(incompleteSignUp.status).toBe(201);
    const incompleteCookie = getAccessCookie(incompleteSignUp);

    const incompleteRes = await request(app).get('/api/wallet').set('Cookie', incompleteCookie);
    expect(incompleteRes.status).toBe(409);
    expect(incompleteRes.body.code).toBe('PROFILE_INCOMPLETE');

    // Two distinct signed-in Students see only their own wallets
    const alice = await signUpAndSetup(app, 'alice-w@example.com', 'AliceWallet');
    const bob = await signUpAndSetup(app, 'bob-w@example.com', 'BobWallet');

    const aliceTask = await request(app)
      .post('/api/tasks')
      .set('Cookie', alice.cookie)
      .send({ title: 'Alice HIGH', targetDate: '2026-11-27', priority: 'HIGH' });
    await request(app)
      .post(`/api/tasks/${aliceTask.body.id}/complete`)
      .set('Cookie', alice.cookie)
      .send({})
      .expect(200);

    const bobTask = await request(app)
      .post('/api/tasks')
      .set('Cookie', bob.cookie)
      .send({ title: 'Bob LOW', targetDate: '2026-11-27', priority: 'LOW' });
    await request(app)
      .post(`/api/tasks/${bobTask.body.id}/complete`)
      .set('Cookie', bob.cookie)
      .send({})
      .expect(200);

    // Bob cannot reach Alice's wallet via query param or sub-path
    const bobWithQuery = await request(app)
      .get(`/api/wallet?userId=${alice.userId}`)
      .set('Cookie', bob.cookie);
    expect(bobWithQuery.status).toBe(200);
    expect(bobWithQuery.body).toEqual({
      points: 5,
      stakedPoints: 0,
      totalPoints: 5,
      coins: 10,
    });

    const bobSubPath = await request(app)
      .get(`/api/wallet/${alice.userId}`)
      .set('Cookie', bob.cookie);
    expect(bobSubPath.status).toBe(404);

    // Alice sees her own balances, and reading across a month boundary mutates nothing
    clock.set('2026-12-02T10:00:00.000Z');
    const aliceSignIn = await request(app)
      .post('/api/auth/sign-in')
      .send({ email: 'alice-w@example.com', password: 'password123' });
    expect(aliceSignIn.status).toBe(200);
    const freshAliceCookie = getAccessCookie(aliceSignIn);

    const aliceWallet = await request(app).get('/api/wallet').set('Cookie', freshAliceCookie);
    expect(aliceWallet.status).toBe(200);
    expect(aliceWallet.body).toEqual({
      points: 5,
      stakedPoints: 0,
      totalPoints: 5,
      coins: 30,
    });

    const aliceResetRows = await pool.query(
      `SELECT 1 FROM economy_transactions WHERE user_id = $1 AND kind = 'MONTHLY_RESET'`,
      [alice.userId],
    );
    expect(aliceResetRows.rows).toEqual([]);
  });
});
