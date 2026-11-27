import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import request from 'supertest';
import {
  InMemoryEconomyService,
  type AppliedResult,
  type AwardInput,
  type ChallengeEscrowInput,
  type ChallengeSettlementOutcome,
  type EconomyService,
  type LeaderboardSnapshots,
  type ResetDueResult,
  type SpendCoinsInput,
  type WalletBalances,
} from '../src/economy/index.js';
import { createApp } from '../src/presentation/app.js';
import { ACCESS_TOKEN_COOKIE } from '../src/presentation/middleware/cookies.js';
import { createLocalJoseJwtVerifier } from '../src/presentation/middleware/jwt-verifier.js';
import { NoopReminderService } from '../src/reminder/index.js';
import { FixedClock } from '../src/shared/clock.js';
import { DOMAIN_CONFIG } from '../src/shared/config.js';
import type { Tx } from '../src/shared/types.js';
import { createTaskService } from '../src/task/index.js';
import { createUserService, FakeAuthGateway } from '../src/user/index.js';
import {
  cleanTestTables,
  createTestPool,
  ensureTestMigrationsApplied,
} from './setup/test-db.js';

/**
 * Spy wrapper around InMemoryEconomyService implementing the EconomyService contract.
 * Records every award call and supports simulating a failing award to verify rollback.
 */
class RecordingEconomyService implements EconomyService {
  readonly awardCalls: AwardInput[] = [];
  failNextAwardWith: Error | null = null;

  constructor(private readonly inner: InMemoryEconomyService) {}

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

describe('S3 Complete Task, Derived Status, and Award Integration (FR-001, FR-006, FR-012, BR-002 to BR-004, BR-006, BR-013, BR-014, AC-001, AC-003, AC-006, AC-012)', () => {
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

  async function buildTestApp(clock = new FixedClock('2026-11-26T10:00:00.000Z')) {
    const authGateway = await FakeAuthGateway.create({ clock });
    const innerEconomy = new InMemoryEconomyService(clock);
    const economyService = new RecordingEconomyService(innerEconomy);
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
      taskService,
      jwtVerifier,
    });

    return { app, clock, innerEconomy, economyService, userService, taskService };
  }

  async function createSignedInStudent(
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

  it('completing High, Medium, and Low Tasks calls award with 5 Points and 30/20/10 Coins and key task:{user_id}:{task_id} (AC-006, BR-014, ADR-002)', async () => {
    const { app, innerEconomy, economyService } = await buildTestApp();
    const { cookie, userId } = await createSignedInStudent(
      app,
      'awards@example.com',
      'AwardStu',
      'UTC',
    );

    const highTask = await request(app)
      .post('/api/tasks')
      .set('Cookie', cookie)
      .send({ title: 'High task', targetDate: '2026-11-26', priority: 'HIGH' });
    const mediumTask = await request(app)
      .post('/api/tasks')
      .set('Cookie', cookie)
      .send({ title: 'Medium task', targetDate: '2026-11-26', priority: 'MEDIUM' });
    const lowTask = await request(app)
      .post('/api/tasks')
      .set('Cookie', cookie)
      .send({ title: 'Low task', targetDate: '2026-11-26', priority: 'LOW' });
    const promotedTask = await request(app)
      .post('/api/tasks')
      .set('Cookie', cookie)
      .send({ title: 'Promoted task', targetDate: '2026-11-26', priority: 'LOW' });

    // Change priority while Pending -> award must use priority at moment of completion (BR-014)
    const promoted = await request(app)
      .patch(`/api/tasks/${promotedTask.body.id}/priority`)
      .set('Cookie', cookie)
      .send({ priority: 'HIGH' });
    expect(promoted.status).toBe(200);

    // Client-supplied award amounts are rejected (never trusted from client)
    const tampered = await request(app)
      .post(`/api/tasks/${highTask.body.id}/complete`)
      .set('Cookie', cookie)
      .send({ points: 999, coins: 9999 });
    expect(tampered.status).toBe(400);
    expect(tampered.body.code).toBe('VALIDATION_ERROR');
    expect(economyService.awardCalls).toHaveLength(0);

    const resHigh = await request(app)
      .post(`/api/tasks/${highTask.body.id}/complete`)
      .set('Cookie', cookie)
      .send({});
    const resMedium = await request(app)
      .post(`/api/tasks/${mediumTask.body.id}/complete`)
      .set('Cookie', cookie)
      .send({});
    const resLow = await request(app)
      .post(`/api/tasks/${lowTask.body.id}/complete`)
      .set('Cookie', cookie)
      .send({});
    const resPromoted = await request(app)
      .post(`/api/tasks/${promotedTask.body.id}/complete`)
      .set('Cookie', cookie)
      .send({});

    for (const res of [resHigh, resMedium, resLow, resPromoted]) {
      expect(res.status).toBe(200);
      expect(res.body.isCompleted).toBe(true);
      expect(res.body.status).toBe('Completed');
    }

    expect(economyService.awardCalls).toEqual([
      {
        userId,
        key: `task:${userId}:${highTask.body.id}`,
        points: DOMAIN_CONFIG.TASK_POINTS,
        coins: DOMAIN_CONFIG.TASK_COINS_BY_PRIORITY.HIGH,
        refType: 'TASK',
        refId: highTask.body.id,
      },
      {
        userId,
        key: `task:${userId}:${mediumTask.body.id}`,
        points: DOMAIN_CONFIG.TASK_POINTS,
        coins: DOMAIN_CONFIG.TASK_COINS_BY_PRIORITY.MEDIUM,
        refType: 'TASK',
        refId: mediumTask.body.id,
      },
      {
        userId,
        key: `task:${userId}:${lowTask.body.id}`,
        points: DOMAIN_CONFIG.TASK_POINTS,
        coins: DOMAIN_CONFIG.TASK_COINS_BY_PRIORITY.LOW,
        refType: 'TASK',
        refId: lowTask.body.id,
      },
      {
        userId,
        key: `task:${userId}:${promotedTask.body.id}`,
        points: DOMAIN_CONFIG.TASK_POINTS,
        coins: DOMAIN_CONFIG.TASK_COINS_BY_PRIORITY.HIGH,
        refType: 'TASK',
        refId: promotedTask.body.id,
      },
    ]);

    expect(innerEconomy.getWalletState(userId)).toEqual({
      pointsBalance: 20,
      reservedPoints: 0,
      coinsBalance: 90,
    });
  });

  it('a completed Task cannot be un-completed or edited (AC-001, AC-003, BR-014, BR-022)', async () => {
    const { app } = await buildTestApp();
    const { cookie } = await createSignedInStudent(
      app,
      'immutable-s3@example.com',
      'FinalStu',
      'UTC',
    );

    const created = await request(app)
      .post('/api/tasks')
      .set('Cookie', cookie)
      .send({ title: 'Finish lab report', targetDate: '2026-11-26', priority: 'MEDIUM' });
    expect(created.status).toBe(201);
    const taskId: string = created.body.id;

    const completed = await request(app)
      .post(`/api/tasks/${taskId}/complete`)
      .set('Cookie', cookie)
      .send({});
    expect(completed.status).toBe(200);
    expect(completed.body.isCompleted).toBe(true);
    expect(completed.body.status).toBe('Completed');

    // Editing priority on a completed Task is rejected with 409 TASK_COMPLETED
    const editPriority = await request(app)
      .patch(`/api/tasks/${taskId}/priority`)
      .set('Cookie', cookie)
      .send({ priority: 'HIGH' });
    expect(editPriority.status).toBe(409);
    expect(editPriority.body.code).toBe('TASK_COMPLETED');

    // Editing target date on a completed Task is rejected with 409 TASK_COMPLETED
    const editDate = await request(app)
      .patch(`/api/tasks/${taskId}/target-date`)
      .set('Cookie', cookie)
      .send({ targetDate: '2026-12-01' });
    expect(editDate.status).toBe(409);
    expect(editDate.body.code).toBe('TASK_COMPLETED');

    // No un-complete route exists
    const postUncomplete = await request(app)
      .post(`/api/tasks/${taskId}/uncomplete`)
      .set('Cookie', cookie)
      .send({});
    expect(postUncomplete.status).toBe(404);

    const deleteComplete = await request(app)
      .delete(`/api/tasks/${taskId}/complete`)
      .set('Cookie', cookie)
      .send({});
    expect(deleteComplete.status).toBe(404);

    const patchGeneric = await request(app)
      .patch(`/api/tasks/${taskId}`)
      .set('Cookie', cookie)
      .send({ isCompleted: false });
    expect(patchGeneric.status).toBe(404);

    // Task stays Completed and unchanged
    const list = await request(app).get('/api/tasks').set('Cookie', cookie);
    expect(list.status).toBe(200);
    expect(list.body.tasks[0]).toMatchObject({
      id: taskId,
      title: 'Finish lab report',
      priority: 'MEDIUM',
      targetDate: '2026-11-26',
      isCompleted: true,
      status: 'Completed',
    });
  });

  it('repeating the complete request (sequentially or concurrently) rejects the second with 409 and calls award only once (BR-013, AC-006, ADR-002)', async () => {
    const { app, innerEconomy, economyService } = await buildTestApp();
    const { cookie, userId } = await createSignedInStudent(
      app,
      'repeat@example.com',
      'RepeatStu',
      'UTC',
    );

    const task1 = await request(app)
      .post('/api/tasks')
      .set('Cookie', cookie)
      .send({ title: 'Sequential repeat', targetDate: '2026-11-26', priority: 'HIGH' });
    expect(task1.status).toBe(201);

    const first = await request(app)
      .post(`/api/tasks/${task1.body.id}/complete`)
      .set('Cookie', cookie)
      .send({});
    expect(first.status).toBe(200);

    const second = await request(app)
      .post(`/api/tasks/${task1.body.id}/complete`)
      .set('Cookie', cookie)
      .send({});
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('TASK_COMPLETED');

    expect(economyService.awardCalls).toHaveLength(1);
    expect(innerEconomy.getWalletState(userId)).toEqual({
      pointsBalance: 5,
      reservedPoints: 0,
      coinsBalance: 30,
    });

    // Concurrent duplicate requests serialize on FOR UPDATE: one 200, one 409, one award call
    const task2 = await request(app)
      .post('/api/tasks')
      .set('Cookie', cookie)
      .send({ title: 'Concurrent repeat', targetDate: '2026-11-26', priority: 'LOW' });
    expect(task2.status).toBe(201);

    const [resA, resB] = await Promise.all([
      request(app).post(`/api/tasks/${task2.body.id}/complete`).set('Cookie', cookie).send({}),
      request(app).post(`/api/tasks/${task2.body.id}/complete`).set('Cookie', cookie).send({}),
    ]);

    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);
    const rejected = resA.status === 409 ? resA : resB;
    expect(rejected.body.code).toBe('TASK_COMPLETED');

    const task2Awards = economyService.awardCalls.filter((c) => c.refId === task2.body.id);
    expect(task2Awards).toHaveLength(1);
    expect(innerEconomy.getWalletState(userId)).toEqual({
      pointsBalance: 10,
      reservedPoints: 0,
      coinsBalance: 40,
    });
  });

  it('rolls back Task completion in PostgreSQL when EconomyService.award throws (ADR-001, ADR-002)', async () => {
    const { app, innerEconomy, economyService } = await buildTestApp();
    const { cookie, userId } = await createSignedInStudent(
      app,
      'rollback@example.com',
      'RollbackStu',
      'UTC',
    );

    const created = await request(app)
      .post('/api/tasks')
      .set('Cookie', cookie)
      .send({ title: 'Atomic task', targetDate: '2026-11-26', priority: 'HIGH' });
    expect(created.status).toBe(201);
    const taskId: string = created.body.id;

    economyService.failNextAwardWith = new Error('Simulated ledger failure');

    const failed = await request(app)
      .post(`/api/tasks/${taskId}/complete`)
      .set('Cookie', cookie)
      .send({});
    expect(failed.status).toBe(500);
    expect(failed.body.code).toBe('INTERNAL_ERROR');

    // Database row must still be is_completed = false
    const dbRow = await pool.query<{ is_completed: boolean }>(
      `SELECT is_completed FROM tasks WHERE id = $1`,
      [taskId],
    );
    expect(dbRow.rows[0]?.is_completed).toBe(false);

    // GET /api/tasks still derives Pending and wallet is untouched
    const listAfterFail = await request(app).get('/api/tasks').set('Cookie', cookie);
    expect(listAfterFail.body.tasks[0]).toMatchObject({
      id: taskId,
      isCompleted: false,
      status: 'Pending',
    });
    expect(innerEconomy.getWalletState(userId)).toEqual({
      pointsBalance: 0,
      reservedPoints: 0,
      coinsBalance: 0,
    });

    // Retry after transient failure succeeds cleanly
    const retried = await request(app)
      .post(`/api/tasks/${taskId}/complete`)
      .set('Cookie', cookie)
      .send({});
    expect(retried.status).toBe(200);
    expect(retried.body.isCompleted).toBe(true);
    expect(retried.body.status).toBe('Completed');
    expect(innerEconomy.getWalletState(userId)).toEqual({
      pointsBalance: 5,
      reservedPoints: 0,
      coinsBalance: 30,
    });
  });

  it('completing an Overdue Task works and uses the same task:{user_id}:{task_id} award key (Glossary 19, ADR-002)', async () => {
    const { app, innerEconomy, economyService } = await buildTestApp(
      new FixedClock('2026-11-26T10:00:00.000Z'),
    );
    const { cookie, userId } = await createSignedInStudent(
      app,
      'overdue@example.com',
      'OverdueStu',
      'UTC',
    );

    const created = await request(app)
      .post('/api/tasks')
      .set('Cookie', cookie)
      .send({ title: 'Past homework', targetDate: '2026-11-20', priority: 'MEDIUM' });
    expect(created.status).toBe(201);
    expect(created.body.status).toBe('Overdue');
    const taskId: string = created.body.id;

    const completed = await request(app)
      .post(`/api/tasks/${taskId}/complete`)
      .set('Cookie', cookie)
      .send({});
    expect(completed.status).toBe(200);
    expect(completed.body.isCompleted).toBe(true);
    expect(completed.body.status).toBe('Completed');

    expect(economyService.awardCalls).toEqual([
      {
        userId,
        key: `task:${userId}:${taskId}`,
        points: DOMAIN_CONFIG.TASK_POINTS,
        coins: DOMAIN_CONFIG.TASK_COINS_BY_PRIORITY.MEDIUM,
        refType: 'TASK',
        refId: taskId,
      },
    ]);
    expect(innerEconomy.getWalletState(userId)).toEqual({
      pointsBalance: 5,
      reservedPoints: 0,
      coinsBalance: 20,
    });

    const list = await request(app).get('/api/tasks').set('Cookie', cookie);
    expect(list.body.tasks[0].status).toBe('Completed');
  });

  it('shows Pending at 23:59 local time, Overdue after local midnight, and Pending again when moved to a later day (AC-012, BR-002, BR-003, BR-006, ADR-003)', async () => {
    // 2026-11-26 23:59 in Asia/Karachi (UTC+5) = 2026-11-26T18:59:00.000Z
    const clock = new FixedClock('2026-11-26T18:59:00.000Z');
    const { app } = await buildTestApp(clock);
    const { cookie } = await createSignedInStudent(
      app,
      'midnight@example.com',
      'MidnightStu',
      'Asia/Karachi',
    );

    const created = await request(app)
      .post('/api/tasks')
      .set('Cookie', cookie)
      .send({ title: 'Midnight boundary task', targetDate: '2026-11-26', priority: 'LOW' });
    expect(created.status).toBe(201);
    const taskId: string = created.body.id;

    // 23:59 local time on target day -> Pending
    const at2359 = await request(app).get('/api/tasks').set('Cookie', cookie);
    expect(at2359.status).toBe(200);
    expect(at2359.body.tasks[0].status).toBe('Pending');

    // 00:00 local time next day -> Overdue
    clock.advanceMinutes(1);
    const afterMidnight = await request(app).get('/api/tasks').set('Cookie', cookie);
    expect(afterMidnight.status).toBe(200);
    expect(afterMidnight.body.tasks[0].status).toBe('Overdue');

    // Moving Overdue Task to today (2026-11-27) makes it Pending again
    const moved = await request(app)
      .patch(`/api/tasks/${taskId}/target-date`)
      .set('Cookie', cookie)
      .send({ targetDate: '2026-11-27' });
    expect(moved.status).toBe(200);
    expect(moved.body.status).toBe('Pending');

    const listAfterMove = await request(app).get('/api/tasks').set('Cookie', cookie);
    expect(listAfterMove.body.tasks[0].status).toBe('Pending');

    // Completing keeps it Completed even after advancing days past target_date
    const completed = await request(app)
      .post(`/api/tasks/${taskId}/complete`)
      .set('Cookie', cookie)
      .send({});
    expect(completed.status).toBe(200);
    expect(completed.body.status).toBe('Completed');

    clock.set('2026-12-01T10:00:00.000Z');
    const freshCookie = await signInFreshCookie(app, 'midnight@example.com');
    const listLater = await request(app).get('/api/tasks').set('Cookie', freshCookie);
    expect(listLater.body.tasks[0].status).toBe('Completed');
  });

  it('derives different statuses for two different timezones at the exact same clock instant (ADR-003)', async () => {
    // 2026-11-26T19:00:00Z = 2026-11-27 00:00 in Asia/Karachi (UTC+5), 2026-11-26 14:00 in America/New_York (UTC-5)
    const clock = new FixedClock('2026-11-26T19:00:00.000Z');
    const { app } = await buildTestApp(clock);

    const karachi = await createSignedInStudent(
      app,
      'tz-khi@example.com',
      'KarachiS3',
      'Asia/Karachi',
    );
    const newYork = await createSignedInStudent(
      app,
      'tz-ny@example.com',
      'NewYorkS3',
      'America/New_York',
    );

    await request(app)
      .post('/api/tasks')
      .set('Cookie', karachi.cookie)
      .send({ title: 'Same target date', targetDate: '2026-11-26', priority: 'MEDIUM' });
    await request(app)
      .post('/api/tasks')
      .set('Cookie', newYork.cookie)
      .send({ title: 'Same target date', targetDate: '2026-11-26', priority: 'MEDIUM' });

    const [khiList, nyList] = await Promise.all([
      request(app).get('/api/tasks').set('Cookie', karachi.cookie),
      request(app).get('/api/tasks').set('Cookie', newYork.cookie),
    ]);

    expect(khiList.status).toBe(200);
    expect(nyList.status).toBe(200);
    expect(khiList.body.tasks[0].status).toBe('Overdue');
    expect(nyList.body.tasks[0].status).toBe('Pending');
  });

  it('enforces authentication, profile setup, JSON-only CSRF guard, and Task ownership on POST /api/tasks/:id/complete (ADR-001, ADR-005)', async () => {
    const { app, economyService } = await buildTestApp();
    const owner = await createSignedInStudent(app, 'owner@example.com', 'OwnerS3', 'UTC');
    const other = await createSignedInStudent(app, 'other@example.com', 'OtherS3', 'UTC');

    const created = await request(app)
      .post('/api/tasks')
      .set('Cookie', owner.cookie)
      .send({ title: 'Owner task', targetDate: '2026-11-26', priority: 'HIGH' });
    const taskId: string = created.body.id;

    // Unauthenticated -> 401
    const unauth = await request(app).post(`/api/tasks/${taskId}/complete`).send({});
    expect(unauth.status).toBe(401);
    expect(unauth.body.code).toBe('UNAUTHORIZED');

    // Incomplete profile -> 409 PROFILE_INCOMPLETE
    const signUp = await request(app)
      .post('/api/auth/sign-up')
      .send({ email: 'incomplete-s3@example.com', password: 'password123' });
    const incompleteCookie = getAccessCookie(signUp);
    const incompleteRes = await request(app)
      .post(`/api/tasks/${taskId}/complete`)
      .set('Cookie', incompleteCookie)
      .send({});
    expect(incompleteRes.status).toBe(409);
    expect(incompleteRes.body.code).toBe('PROFILE_INCOMPLETE');

    // Non-JSON -> 415 UNSUPPORTED_MEDIA_TYPE
    const nonJson = await request(app)
      .post(`/api/tasks/${taskId}/complete`)
      .set('Cookie', owner.cookie)
      .set('Content-Type', 'text/plain')
      .send('complete');
    expect(nonJson.status).toBe(415);
    expect(nonJson.body.code).toBe('UNSUPPORTED_MEDIA_TYPE');

    // Another Student cannot complete owner's Task -> 404 TASK_NOT_FOUND
    const hijack = await request(app)
      .post(`/api/tasks/${taskId}/complete`)
      .set('Cookie', other.cookie)
      .send({});
    expect(hijack.status).toBe(404);
    expect(hijack.body.code).toBe('TASK_NOT_FOUND');

    // Malformed UUID -> 404 TASK_NOT_FOUND
    const malformed = await request(app)
      .post('/api/tasks/not-a-uuid/complete')
      .set('Cookie', owner.cookie)
      .send({});
    expect(malformed.status).toBe(404);
    expect(malformed.body.code).toBe('TASK_NOT_FOUND');

    // Non-existent UUID -> 404 TASK_NOT_FOUND
    const missing = await request(app)
      .post('/api/tasks/00000000-0000-4000-8000-000000000000/complete')
      .set('Cookie', owner.cookie)
      .send({});
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('TASK_NOT_FOUND');

    // No awards were made and owner's Task is still Pending
    expect(economyService.awardCalls).toHaveLength(0);
    const ownerList = await request(app).get('/api/tasks').set('Cookie', owner.cookie);
    expect(ownerList.body.tasks[0]).toMatchObject({
      id: taskId,
      isCompleted: false,
      status: 'Pending',
    });
  });
});
