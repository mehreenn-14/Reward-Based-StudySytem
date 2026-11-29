import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import request from 'supertest';
import { AccountDeletionFlow } from '../client/src/accountDeletionFlow.js';
import type { ChallengeAccountDeletion } from '../src/challenge/index.js';
import { withTransaction } from '../src/data-access/tx.js';
import { PgEconomyService } from '../src/economy/index.js';
import { createApp } from '../src/presentation/app.js';
import {
  ACCESS_TOKEN_COOKIE,
  REFRESH_COOKIE_PATH,
  REFRESH_TOKEN_COOKIE,
} from '../src/presentation/middleware/cookies.js';
import { createLocalJoseJwtVerifier } from '../src/presentation/middleware/jwt-verifier.js';
import {
  createReminderService,
  FakeEmailService,
  type ReminderService,
} from '../src/reminder/index.js';
import { createRewardService } from '../src/reward/index.js';
import { FixedClock } from '../src/shared/clock.js';
import type { Tx } from '../src/shared/types.js';
import { createStudyService } from '../src/study/index.js';
import { createTaskService } from '../src/task/index.js';
import { createWallNoteService } from '../src/wall-note/index.js';
import {
  AuthProviderError,
  createUserService,
  FakeAuthGateway,
} from '../src/user/index.js';
import {
  cleanTestTables,
  createTestPool,
  ensureTestMigrationsApplied,
} from './setup/test-db.js';

function getSetCookies(res: request.Response): string[] {
  const header = res.headers['set-cookie'];
  if (!header) return [];
  return Array.isArray(header) ? header : [header];
}

function extractCookiePair(res: request.Response, name: string): string {
  const match = getSetCookies(res).find((c) => c.startsWith(`${name}=`));
  if (!match) {
    throw new Error(`Cookie "${name}" not found in Set-Cookie headers`);
  }
  return match.split(';')[0]!;
}

class SpyChallengeAccountDeletion implements ChallengeAccountDeletion {
  readonly calls: Array<{ userId: string; profileWasStillActive: boolean }> = [];
  shouldThrow = false;

  async cancelOpenChallengesForUser(tx: Tx, userId: string): Promise<void> {
    // Prove tx is a live database transaction handle and challenge cancellation runs BEFORE anonymisation
    const res = await tx.query<{ deleted_at: Date | null }>(
      `SELECT deleted_at FROM user_profiles WHERE id = $1`,
      [userId],
    );
    if (this.shouldThrow) {
      throw new Error('Simulated ChallengeService failure');
    }
    this.calls.push({
      userId,
      profileWasStillActive: res.rows[0]?.deleted_at === null,
    });
  }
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

describe('S15 Account Deletion Key Checks (AC-024, BR-010, ADR-001, ADR-002, ADR-004, ADR-005)', () => {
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

  async function buildTestApp(options: {
    clock?: FixedClock;
    cookieSecure?: boolean;
    failReminderDelete?: boolean;
  } = {}) {
    const clock = options.clock ?? new FixedClock('2026-11-28T10:00:00.000Z');
    const authGateway = await FakeAuthGateway.create({ clock });
    const emailService = new FakeEmailService();
    const economyService = new PgEconomyService(pool, clock);
    const realReminderService = createReminderService({ pool, emailService, clock });
    const reminderService: ReminderService = options.failReminderDelete
      ? {
          createSchedule: (...args) => realReminderService.createSchedule(...args),
          listSchedules: (...args) => realReminderService.listSchedules(...args),
          deleteSchedule: (...args) => realReminderService.deleteSchedule(...args),
          consumeFailureNotices: (...args) => realReminderService.consumeFailureNotices(...args),
          rescheduleForTimezoneChange: (...args) =>
            realReminderService.rescheduleForTimezoneChange(...args),
          deleteAllForUser: async () => {
            throw new Error('Simulated ReminderService deleteAllForUser failure');
          },
          runStartupSweep: () => realReminderService.runStartupSweep(),
          reapExpiredLeases: () => realReminderService.reapExpiredLeases(),
          processDueReminders: (...args) => realReminderService.processDueReminders(...args),
          recordAlert: (...args) => realReminderService.recordAlert(...args),
          listAlerts: (...args) => realReminderService.listAlerts(...args),
          requeueReminder: (...args) => realReminderService.requeueReminder(...args),
        }
      : realReminderService;

    const taskService = createTaskService({ pool, economyService, clock });
    const studyService = createStudyService({ pool, clock, economyService, reminderService });
    const rewardService = createRewardService({ pool, economyService });
    const wallNoteService = createWallNoteService(pool, clock);
    const challengeService = new SpyChallengeAccountDeletion();
    let onAccountDeletedCalls = 0;

    const userService = createUserService({
      pool,
      economyService,
      reminderService,
      taskService,
      studyService,
      rewardService,
      challengeService,
      wallNoteService,
      onAccountDeleted: () => {
        onAccountDeletedCalls += 1;
      },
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
      cookieSecure: options.cookieSecure ?? false,
      userService,
      economyService,
      taskService,
      studyService,
      rewardService,
      reminderService,
      jwtVerifier,
      clock,
      wallNoteService,
    });

    return {
      app,
      clock,
      authGateway,
      economyService,
      taskService,
      studyService,
      rewardService,
      reminderService: realReminderService,
      challengeService,
      wallNoteService,
      userService,
      getOnAccountDeletedCalls: () => onAccountDeletedCalls,
    };
  }

  async function createStudent(
    app: ReturnType<typeof createApp>,
    email: string,
    displayName: string,
    timezone: string,
    password = 'password123',
  ): Promise<{
    userId: string;
    accessCookie: string;
    refreshCookie: string;
    authSubject: string;
  }> {
    const signUpRes = await request(app).post('/api/auth/sign-up').send({ email, password });
    expect(signUpRes.status).toBe(201);
    const accessCookie = extractCookiePair(signUpRes, ACCESS_TOKEN_COOKIE);
    const refreshCookie = extractCookiePair(signUpRes, REFRESH_TOKEN_COOKIE);

    const setupRes = await request(app)
      .post('/api/profile/setup')
      .set('Cookie', accessCookie)
      .send({ displayName, timezone });
    expect(setupRes.status).toBe(200);
    const userId = setupRes.body.id as string;

    const subRow = await pool.query<{ auth_subject: string }>(
      `SELECT auth_subject FROM user_profiles WHERE id = $1`,
      [userId],
    );
    return {
      userId,
      accessCookie,
      refreshCookie,
      authSubject: subRow.rows[0]!.auth_subject,
    };
  }

  async function seedAllStudentData(params: {
    app: ReturnType<typeof createApp>;
    economyService: PgEconomyService;
    clock: FixedClock;
    userId: string;
    accessCookie: string;
    label: string;
  }) {
    const { app, economyService, clock, userId, accessCookie, label } = params;

    // 1. Tasks: one completed (earns 5 Points + 30 Coins) and one pending
    const tDone = await request(app)
      .post('/api/tasks')
      .set('Cookie', accessCookie)
      .send({ title: `${label} completed task`, targetDate: '2026-11-28', priority: 'HIGH' });
    expect(tDone.status).toBe(201);
    await request(app)
      .post(`/api/tasks/${tDone.body.id}/complete`)
      .set('Cookie', accessCookie)
      .send({})
      .expect(200);

    await request(app)
      .post('/api/tasks')
      .set('Cookie', accessCookie)
      .send({ title: `${label} pending task`, targetDate: '2026-11-29', priority: 'LOW' })
      .expect(201);

    // 2. Rewards (create 2, buy 1 for 10 Coins -> writes REDEEM row) + Long-Term Goals (2)
    const r1 = await request(app)
      .post('/api/rewards')
      .set('Cookie', accessCookie)
      .send({ title: `${label} coffee`, cost: 10 });
    expect(r1.status).toBe(201);
    await request(app)
      .post('/api/rewards')
      .set('Cookie', accessCookie)
      .send({ title: `${label} movie`, cost: 50 })
      .expect(201);

    await request(app)
      .post(`/api/rewards/${r1.body.id}/buy`)
      .set('Cookie', accessCookie)
      .send({ requestId: `00000000-0000-4000-8000-${userId.slice(-12)}` })
      .expect(200);

    await request(app)
      .post('/api/goals')
      .set('Cookie', accessCookie)
      .send({ text: `${label} ace finals` })
      .expect(201);
    await request(app)
      .post('/api/goals')
      .set('Cookie', accessCookie)
      .send({ text: `${label} read every day` })
      .expect(201);

    await request(app)
      .post('/api/wall-notes')
      .set('Cookie', accessCookie)
      .send({ text: `${label} private wall note` })
      .expect(201);
    await request(app)
      .post('/api/wall-notes')
      .set('Cookie', accessCookie)
      .send({ text: `${label} second private wall note` })
      .expect(201);

    // 3. Study data: one STOPPED session with closed segment + study_payments row + matching study award in ledger,
    //    plus one currently ACTIVE session with an open segment.
    const started1 = await request(app)
      .post('/api/study/sessions')
      .set('Cookie', accessCookie)
      .send({});
    expect(started1.status).toBe(201);
    const stoppedSessionId = started1.body.session.id as string;

    clock.advanceMinutes(2);
    await request(app)
      .post('/api/study/sessions/current/stop')
      .set('Cookie', accessCookie)
      .send({})
      .expect(200);

    // Seed a study_payments row and its corresponding EconomyService study award (not reversed on deletion)
    await pool.query(
      `INSERT INTO study_payments (session_id, user_id, local_date, event_no, coins_paid, points_paid)
       VALUES ($1, $2, '2026-11-28', 1, 20, 10)`,
      [stoppedSessionId, userId],
    );
    await withTransaction(pool, (tx) =>
      economyService.award(tx, {
        userId,
        key: `study:${userId}:${stoppedSessionId}:1:2026-11-28`,
        points: 10,
        coins: 20,
        refType: 'STUDY',
        refId: stoppedSessionId,
      }),
    );

    // Start a second session left ACTIVE during deletion
    await request(app)
      .post('/api/study/sessions')
      .set('Cookie', accessCookie)
      .send({})
      .expect(201);

    // 4. Reminders: ONE_OFF and DAILY schedules + queued scheduled_reminders
    await request(app)
      .post('/api/reminders')
      .set('Cookie', accessCookie)
      .send({
        kind: 'ONE_OFF',
        localDate: '2026-12-01',
        localTime: '09:00',
        message: `${label} one-off reminder`,
      })
      .expect(201);

    await request(app)
      .post('/api/reminders')
      .set('Cookie', accessCookie)
      .send({
        kind: 'DAILY',
        localTime: '18:30',
        message: `${label} daily reminder`,
      })
      .expect(201);
  }

  it('deletes all personal domain data, calls Challenge deletion hook, anonymises profile, keeps reconciled wallet/ledger, leaves leaderboard, blocks old session/sign-in, frees display name, and never touches another Student (AC-024, BR-010)', async () => {
    const clock = new FixedClock('2026-11-28T10:00:00.000Z');
    const {
      app,
      authGateway,
      economyService,
      challengeService,
      getOnAccountDeletedCalls,
    } = await buildTestApp({ clock });

    const studentA = await createStudent(app, 'alice@example.com', 'AliceStu', 'Asia/Karachi');
    const studentB = await createStudent(app, 'bob@example.com', 'BobStu', 'UTC');

    await seedAllStudentData({
      app,
      economyService,
      clock,
      userId: studentA.userId,
      accessCookie: studentA.accessCookie,
      label: 'Alice',
    });
    await seedAllStudentData({
      app,
      economyService,
      clock,
      userId: studentB.userId,
      accessCookie: studentB.accessCookie,
      label: 'Bob',
    });

    // Give Alice 5 extra Points so she is unmistakably rank 1 on the leaderboard before deletion
    await withTransaction(pool, (tx) =>
      economyService.award(tx, {
        userId: studentA.userId,
        key: `task:${studentA.userId}:extra-rank-check`,
        points: 5,
        coins: 0,
      }),
    );

    const boardBefore = await economyService.getLeaderboard([studentA.userId, studentB.userId]);
    expect(boardBefore[studentB.userId]?.map((r) => r.displayName)).toEqual(['AliceStu', 'BobStu']);

    // Snapshot Alice's wallet and ledger before deletion (study payments + task awards + reward purchase)
    const walletBefore = await pool.query<{
      points_balance: number;
      reserved_points: number;
      coins_balance: number;
    }>(
      `SELECT points_balance, reserved_points, coins_balance FROM wallets WHERE user_id = $1`,
      [studentA.userId],
    );
    expect(walletBefore.rows[0]).toEqual({
      points_balance: 20, // 5 (task) + 10 (study) + 5 (extra)
      reserved_points: 0,
      coins_balance: 40, // 30 (task) - 10 (reward) + 20 (study)
    });
    const ledgerCountBefore = await pool.query<{ c: number }>(
      `SELECT COUNT(*)::int AS c FROM economy_transactions WHERE user_id = $1`,
      [studentA.userId],
    );
    expect(ledgerCountBefore.rows[0]?.c).toBe(4);

    // Delete Student A's account
    const deleteTime = new Date('2026-11-28T10:15:00.000Z');
    clock.set(deleteTime);
    const deleteRes = await request(app)
      .delete('/api/profile')
      .set('Cookie', studentA.accessCookie)
      .send({});

    expect(deleteRes.status).toBe(200);
    expect(deleteRes.body).toEqual({ deleted: true });

    // Both cookies cleared with matching paths
    const clearedCookies = getSetCookies(deleteRes);
    const clearedAccess = clearedCookies.find((c) => c.startsWith(`${ACCESS_TOKEN_COOKIE}=`))!;
    const clearedRefresh = clearedCookies.find((c) => c.startsWith(`${REFRESH_TOKEN_COOKIE}=`))!;
    expect(clearedAccess).toContain(`${ACCESS_TOKEN_COOKIE}=;`);
    expect(clearedAccess).toContain('Path=/');
    expect(clearedAccess).toContain('Expires=Thu, 01 Jan 1970 00:00:00 GMT');
    expect(clearedRefresh).toContain(`${REFRESH_TOKEN_COOKIE}=;`);
    expect(clearedRefresh).toContain(`Path=${REFRESH_COOKIE_PATH}`);
    expect(clearedRefresh).toContain('Expires=Thu, 01 Jan 1970 00:00:00 GMT');

    // Pending ChallengeAccountDeletion interface called once inside the tx before anonymisation
    expect(challengeService.calls).toEqual([
      { userId: studentA.userId, profileWasStillActive: true },
    ]);

    // Provider deleteUser called once for Student A's authSubject
    expect(authGateway.deletedSubjects).toEqual([studentA.authSubject]);
    expect(getOnAccountDeletedCalls()).toBe(1);

    // Zero domain personal rows remain for Student A across ALL owning tables
    for (const table of [
      'tasks',
      'study_payments',
      'study_segments',
      'study_sessions',
      'rewards',
      'long_term_goals',
      'wall_notes',
      'scheduled_reminders',
      'reminder_schedules',
    ]) {
      const remaining = await pool.query<{ c: number }>(
        `SELECT COUNT(*)::int AS c FROM ${table} WHERE user_id = $1`,
        [studentA.userId],
      );
      expect(remaining.rows[0]?.c, `expected 0 rows in ${table} for deleted Student A`).toBe(0);
    }

    // No recipient_email copy remains anywhere in reminder_schedules
    const emailCopies = await pool.query<{ c: number }>(
      `SELECT COUNT(*)::int AS c FROM reminder_schedules WHERE recipient_email = $1`,
      ['alice@example.com'],
    );
    expect(emailCopies.rows[0]?.c).toBe(0);

    // Profile row remains anonymised (NULL email, display_name, auth_subject; deleted_at set)
    const profileAfter = await pool.query<{
      email: string | null;
      display_name: string | null;
      auth_subject: string | null;
      deleted_at: Date | null;
    }>(
      `SELECT email, display_name, auth_subject, deleted_at FROM user_profiles WHERE id = $1`,
      [studentA.userId],
    );
    expect(profileAfter.rows).toHaveLength(1);
    expect(profileAfter.rows[0]).toEqual({
      email: null,
      display_name: null,
      auth_subject: null,
      deleted_at: deleteTime,
    });

    // Wallet & ledger rows remain untouched (study payments NOT reversed) and still reconcile
    const walletAfter = await pool.query<{
      points_balance: number;
      reserved_points: number;
      coins_balance: number;
    }>(
      `SELECT points_balance, reserved_points, coins_balance FROM wallets WHERE user_id = $1`,
      [studentA.userId],
    );
    expect(walletAfter.rows[0]).toEqual(walletBefore.rows[0]);
    const ledgerCountAfter = await pool.query<{ c: number }>(
      `SELECT COUNT(*)::int AS c FROM economy_transactions WHERE user_id = $1`,
      [studentA.userId],
    );
    expect(ledgerCountAfter.rows[0]?.c).toBe(4);
    await assertLedgerReconciles(pool, studentA.userId);

    // Deleted Student is excluded from the leaderboard (ADR-004)
    const boardAfter = await economyService.getLeaderboard([studentB.userId]);
    expect(boardAfter[studentB.userId]).toEqual([
      { rank: 1, displayName: 'BobStu', totalPoints: 15 },
    ]);

    // Post-deletion: sign-in fails, refresh fails, and old unexpired session cookie gets 401 without re-provisioning
    const signInAfter = await request(app)
      .post('/api/auth/sign-in')
      .send({ email: 'alice@example.com', password: 'password123' });
    expect(signInAfter.status).toBe(401);
    expect(signInAfter.body.code).toBe('INVALID_CREDENTIALS');

    const refreshAfter = await request(app)
      .post('/api/auth/refresh')
      .set('Cookie', studentA.refreshCookie)
      .send({});
    expect(refreshAfter.status).toBe(401);

    const profileCountBeforeReplay = await pool.query<{ c: number }>(
      `SELECT COUNT(*)::int AS c FROM user_profiles`,
    );
    const oldMeRes = await request(app).get('/api/me').set('Cookie', studentA.accessCookie);
    expect(oldMeRes.status).toBe(401);
    expect(oldMeRes.body.code).toBe('UNAUTHORIZED');

    const oldTasksRes = await request(app).get('/api/tasks').set('Cookie', studentA.accessCookie);
    expect(oldTasksRes.status).toBe(401);
    expect(oldTasksRes.body.code).toBe('UNAUTHORIZED');

    const profileCountAfterReplay = await pool.query<{ c: number }>(
      `SELECT COUNT(*)::int AS c FROM user_profiles`,
    );
    expect(profileCountAfterReplay.rows[0]?.c).toBe(profileCountBeforeReplay.rows[0]?.c);

    // Display name is free for case-insensitive reuse by another Student
    const studentC = await createStudent(app, 'carol@example.com', 'alicestu', 'UTC');
    expect(studentC.userId).not.toBe(studentA.userId);

    // Student B's data is completely untouched
    const bobProfile = await pool.query<{ display_name: string; deleted_at: Date | null }>(
      `SELECT display_name, deleted_at FROM user_profiles WHERE id = $1`,
      [studentB.userId],
    );
    expect(bobProfile.rows[0]).toEqual({ display_name: 'BobStu', deleted_at: null });
    for (const [table, expectedCount] of [
      ['tasks', 2],
      ['study_sessions', 2],
      ['study_segments', 2],
      ['study_payments', 1],
      ['rewards', 2],
      ['long_term_goals', 2],
      ['wall_notes', 2],
      ['reminder_schedules', 2],
      ['scheduled_reminders', 2],
    ] as const) {
      const bobRows = await pool.query<{ c: number }>(
        `SELECT COUNT(*)::int AS c FROM ${table} WHERE user_id = $1`,
        [studentB.userId],
      );
      expect(bobRows.rows[0]?.c, `Student B rows in ${table}`).toBe(expectedCount);
    }
    await assertLedgerReconciles(pool, studentB.userId);
  });

  it('deletes PAUSED and STOPPED study sessions, segments, and payments, and finalizeTimedOut() cannot fail or pay for a deleted Student', async () => {
    const clock = new FixedClock('2026-11-28T08:00:00.000Z');
    const { app, economyService, studyService } = await buildTestApp({ clock });

    // Student 1: PAUSED + STOPPED sessions + segments + study_payments
    const pausedStu = await createStudent(app, 'paused@example.com', 'PausedStu', 'UTC');
    const s1 = await request(app)
      .post('/api/study/sessions')
      .set('Cookie', pausedStu.accessCookie)
      .send({});
    expect(s1.status).toBe(201);
    const stoppedId = s1.body.session.id as string;
    clock.advanceMinutes(2);
    await request(app)
      .post('/api/study/sessions/current/stop')
      .set('Cookie', pausedStu.accessCookie)
      .send({})
      .expect(200);
    await pool.query(
      `INSERT INTO study_payments (session_id, user_id, local_date, event_no, coins_paid, points_paid)
       VALUES ($1, $2, '2026-11-28', 1, 10, 5)`,
      [stoppedId, pausedStu.userId],
    );
    await withTransaction(pool, (tx) =>
      economyService.award(tx, {
        userId: pausedStu.userId,
        key: `study:${pausedStu.userId}:${stoppedId}:1:2026-11-28`,
        points: 5,
        coins: 10,
      }),
    );

    // Start a second session and PAUSE it
    await request(app)
      .post('/api/study/sessions')
      .set('Cookie', pausedStu.accessCookie)
      .send({})
      .expect(201);
    clock.advanceMinutes(2);
    const paused = await request(app)
      .post('/api/study/sessions/current/pause')
      .set('Cookie', pausedStu.accessCookie)
      .send({});
    expect(paused.status).toBe(200);
    expect(paused.body.session.state).toBe('PAUSED');

    // Student 2: ACTIVE session that will become timed-out (> 185m) right after deletion
    const timedOutStu = await createStudent(app, 'timeout@example.com', 'TimeoutStu', 'UTC');
    await request(app)
      .post('/api/study/sessions')
      .set('Cookie', timedOutStu.accessCookie)
      .send({})
      .expect(201);

    // Delete both accounts
    await request(app)
      .delete('/api/profile')
      .set('Cookie', pausedStu.accessCookie)
      .send({})
      .expect(200);
    await request(app)
      .delete('/api/profile')
      .set('Cookie', timedOutStu.accessCookie)
      .send({})
      .expect(200);

    for (const userId of [pausedStu.userId, timedOutStu.userId]) {
      for (const table of ['study_payments', 'study_segments', 'study_sessions']) {
        const res = await pool.query<{ c: number }>(
          `SELECT COUNT(*)::int AS c FROM ${table} WHERE user_id = $1`,
          [userId],
        );
        expect(res.rows[0]?.c).toBe(0);
      }
    }

    // Advance past 185 minutes and run scheduler finalizeTimedOut(): must succeed with 0 finalized and 0 new awards
    clock.advanceMinutes(190);
    const finalized = await studyService.finalizeTimedOut();
    expect(finalized.finalizedCount).toBe(0);

    // Already-paid study award for pausedStu stays untouched and reconciled; timedOutStu stays at 0
    await assertLedgerReconciles(pool, pausedStu.userId);
    const pausedWallet = await pool.query<{ points_balance: number; coins_balance: number }>(
      `SELECT points_balance, coins_balance FROM wallets WHERE user_id = $1`,
      [pausedStu.userId],
    );
    expect(pausedWallet.rows[0]).toEqual({ points_balance: 5, coins_balance: 10 });

    const timedOutWallet = await pool.query<{ points_balance: number; coins_balance: number }>(
      `SELECT points_balance, coins_balance FROM wallets WHERE user_id = $1`,
      [timedOutStu.userId],
    );
    expect(timedOutWallet.rows[0]).toEqual({ points_balance: 0, coins_balance: 0 });
  });

  it('calls AuthGateway.deleteUser strictly after COMMIT with no database transaction or lock open (ADR-001, ADR-005)', async () => {
    const clock = new FixedClock('2026-11-28T10:00:00.000Z');
    const { app, authGateway, economyService } = await buildTestApp({ clock });
    const stu = await createStudent(app, 'aftercommit@example.com', 'AfterCommit', 'UTC');

    await seedAllStudentData({
      app,
      economyService,
      clock,
      userId: stu.userId,
      accessCookie: stu.accessCookie,
      label: 'CommitCheck',
    });

    let verifiedCommittedOutsideTx = false;
    authGateway.setDeleteUserHook(async () => {
      // Query on an independent connection from the pool:
      // 1. Committed anonymisation and deletes are already visible.
      // 2. FOR UPDATE NOWAIT succeeds immediately (no transaction/lock still held).
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const profile = await client.query<{
          email: string | null;
          display_name: string | null;
          auth_subject: string | null;
          deleted_at: Date | null;
        }>(
          `SELECT email, display_name, auth_subject, deleted_at
           FROM user_profiles
           WHERE id = $1
           FOR UPDATE NOWAIT`,
          [stu.userId],
        );
        expect(profile.rows[0]?.email).toBeNull();
        expect(profile.rows[0]?.display_name).toBeNull();
        expect(profile.rows[0]?.auth_subject).toBeNull();
        expect(profile.rows[0]?.deleted_at).not.toBeNull();

        const tasks = await client.query<{ c: number }>(
          `SELECT COUNT(*)::int AS c FROM tasks WHERE user_id = $1`,
          [stu.userId],
        );
        expect(tasks.rows[0]?.c).toBe(0);

        const sessions = await client.query<{ c: number }>(
          `SELECT COUNT(*)::int AS c FROM study_sessions WHERE user_id = $1`,
          [stu.userId],
        );
        expect(sessions.rows[0]?.c).toBe(0);

        await client.query('COMMIT');
        verifiedCommittedOutsideTx = true;
      } finally {
        client.release();
      }
    });

    const res = await request(app)
      .delete('/api/profile')
      .set('Cookie', stu.accessCookie)
      .send({});
    expect(res.status).toBe(200);
    expect(verifiedCommittedOutsideTx).toBe(true);
  });

  it('keeps DB deletion committed and records a non-PII operator alert when AuthGateway.deleteUser fails (ADR-005)', async () => {
    const clock = new FixedClock('2026-11-28T10:00:00.000Z');
    const { app, authGateway, economyService, reminderService } = await buildTestApp({ clock });
    const email = 'providerfail@example.com';
    const displayName = 'ProviderFailStu';
    const stu = await createStudent(app, email, displayName, 'UTC');

    await seedAllStudentData({
      app,
      economyService,
      clock,
      userId: stu.userId,
      accessCookie: stu.accessCookie,
      label: 'FailProv',
    });

    // Simulate provider failure whose raw message even contains sensitive PII
    authGateway.setDeleteUserHook(async () => {
      throw new AuthProviderError(`Provider error for ${email} (${stu.authSubject})`);
    });

    const res = await request(app)
      .delete('/api/profile')
      .set('Cookie', stu.accessCookie)
      .send({});

    // DB deletion stays committed and cookies are cleared so the Student is signed out
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ deleted: true });
    expect(getSetCookies(res).some((c) => c.startsWith(`${ACCESS_TOKEN_COOKIE}=;`))).toBe(true);
    expect(getSetCookies(res).some((c) => c.startsWith(`${REFRESH_TOKEN_COOKIE}=;`))).toBe(true);

    // Profile is anonymised and personal tables are empty
    const profile = await pool.query<{
      email: string | null;
      display_name: string | null;
      auth_subject: string | null;
      deleted_at: Date | null;
    }>(
      `SELECT email, display_name, auth_subject, deleted_at FROM user_profiles WHERE id = $1`,
      [stu.userId],
    );
    expect(profile.rows[0]?.email).toBeNull();
    expect(profile.rows[0]?.display_name).toBeNull();
    expect(profile.rows[0]?.auth_subject).toBeNull();
    expect(profile.rows[0]?.deleted_at).not.toBeNull();

    const tasks = await pool.query<{ c: number }>(
      `SELECT COUNT(*)::int AS c FROM tasks WHERE user_id = $1`,
      [stu.userId],
    );
    expect(tasks.rows[0]?.c).toBe(0);
    await assertLedgerReconciles(pool, stu.userId);

    // Old session cookie is rejected with 401
    const oldMe = await request(app).get('/api/me').set('Cookie', stu.accessCookie);
    expect(oldMe.status).toBe(401);

    // Exactly one alert recorded via ReminderService.recordAlert with NO personal data
    const alerts = await reminderService.listAlerts(10);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.kind).toBe('ACCOUNT_DELETION_PROVIDER_FAILED');
    expect(alerts[0]?.detail).toContain(stu.userId);
    expect(alerts[0]?.detail).toContain('AUTH_PROVIDER_ERROR');
    expect(alerts[0]?.detail).not.toContain(email);
    expect(alerts[0]?.detail).not.toContain(displayName);
    expect(alerts[0]?.detail).not.toContain(stu.authSubject);
  });

  it('rolls back all deletions completely and never calls AuthGateway.deleteUser if any DB step fails', async () => {
    const clock = new FixedClock('2026-11-28T10:00:00.000Z');
    const {
      app,
      authGateway,
      economyService,
      getOnAccountDeletedCalls,
    } = await buildTestApp({ clock, failReminderDelete: true });
    const stu = await createStudent(app, 'rollback@example.com', 'RollbackStu', 'UTC');

    await seedAllStudentData({
      app,
      economyService,
      clock,
      userId: stu.userId,
      accessCookie: stu.accessCookie,
      label: 'Rollback',
    });

    // ReminderService.deleteAllForUser throws AFTER Challenge, Tasks, Study, and Rewards ran inside tx
    const res = await request(app)
      .delete('/api/profile')
      .set('Cookie', stu.accessCookie)
      .send({});
    expect(res.status).toBe(500);

    // Provider deleteUser was NEVER called and afterCommit did NOT run
    expect(authGateway.deletedSubjects).toEqual([]);
    expect(getOnAccountDeletedCalls()).toBe(0);

    // Profile is still active and NOT anonymised
    const profile = await pool.query<{
      email: string | null;
      display_name: string | null;
      auth_subject: string | null;
      deleted_at: Date | null;
    }>(
      `SELECT email, display_name, auth_subject, deleted_at FROM user_profiles WHERE id = $1`,
      [stu.userId],
    );
    expect(profile.rows[0]).toEqual({
      email: 'rollback@example.com',
      display_name: 'RollbackStu',
      auth_subject: stu.authSubject,
      deleted_at: null,
    });

    // Every domain table rolled back cleanly
    for (const [table, expectedCount] of [
      ['tasks', 2],
      ['study_sessions', 2],
      ['study_segments', 2],
      ['study_payments', 1],
      ['rewards', 2],
      ['long_term_goals', 2],
      ['wall_notes', 2],
      ['reminder_schedules', 2],
      ['scheduled_reminders', 2],
    ] as const) {
      const countRes = await pool.query<{ c: number }>(
        `SELECT COUNT(*)::int AS c FROM ${table} WHERE user_id = $1`,
        [stu.userId],
      );
      expect(countRes.rows[0]?.c, `rolled-back ${table}`).toBe(expectedCount);
    }
    await assertLedgerReconciles(pool, stu.userId);
  });

  it('enforces auth (401), incomplete profile (409), JSON-only (415), strict empty body (400), and Secure cookie flag on DELETE /api/profile', async () => {
    const { app } = await buildTestApp({ cookieSecure: true });

    // Unauthenticated -> 401
    const unauth = await request(app).delete('/api/profile').send({});
    expect(unauth.status).toBe(401);
    expect(unauth.body.code).toBe('UNAUTHORIZED');

    // Sign up without completing setup -> 409 PROFILE_INCOMPLETE
    const signUp = await request(app)
      .post('/api/auth/sign-up')
      .send({ email: 'incomplete-del@example.com', password: 'password123' });
    expect(signUp.status).toBe(201);
    const incompleteCookie = extractCookiePair(signUp, ACCESS_TOKEN_COOKIE);

    const incompleteRes = await request(app)
      .delete('/api/profile')
      .set('Cookie', incompleteCookie)
      .send({});
    expect(incompleteRes.status).toBe(409);
    expect(incompleteRes.body.code).toBe('PROFILE_INCOMPLETE');

    // Complete setup
    const setupRes = await request(app)
      .post('/api/profile/setup')
      .set('Cookie', incompleteCookie)
      .send({ displayName: 'GuardStu', timezone: 'UTC' });
    expect(setupRes.status).toBe(200);
    const userId = setupRes.body.id as string;

    // Non-JSON -> 415
    const nonJson = await request(app)
      .delete('/api/profile')
      .set('Cookie', incompleteCookie)
      .set('Content-Type', 'text/plain')
      .send('delete');
    expect(nonJson.status).toBe(415);
    expect(nonJson.body.code).toBe('UNSUPPORTED_MEDIA_TYPE');

    // Unknown fields rejected with 400 VALIDATION_ERROR without deleting account
    for (const badBody of [{ userId }, { confirm: true }, { extra: 'nope' }, ['not-an-object']]) {
      const badRes = await request(app)
        .delete('/api/profile')
        .set('Cookie', incompleteCookie)
        .send(badBody);
      expect(badRes.status).toBe(400);
      expect(badRes.body.code).toBe('VALIDATION_ERROR');
    }

    // Account still active
    const stillActive = await request(app).get('/api/me').set('Cookie', incompleteCookie);
    expect(stillActive.status).toBe(200);

    // Valid delete sets Secure on cleared cookies when cookieSecure=true
    const okRes = await request(app)
      .delete('/api/profile')
      .set('Cookie', incompleteCookie)
      .send({});
    expect(okRes.status).toBe(200);
    for (const cookie of getSetCookies(okRes)) {
      expect(cookie).toContain('Secure');
    }
  });

  it('client AccountDeletionFlow: Cancel sends no request, Confirm deduplicates in-flight clicks, and failure keeps error visible', async () => {
    const flow = new AccountDeletionFlow();
    let deleteCalls = 0;
    let deletedCallbackCalls = 0;

    // Open confirmation then Cancel -> 0 requests sent
    expect(flow.openConfirmation().confirming).toBe(true);
    expect(flow.cancelConfirmation().confirming).toBe(false);
    expect(deleteCalls).toBe(0);

    // Confirming while not open does nothing
    const ignored = await flow.confirmDelete(
      async () => {
        deleteCalls += 1;
        return { deleted: true };
      },
      () => {
        deletedCallbackCalls += 1;
      },
    );
    expect(ignored).toBe(false);
    expect(deleteCalls).toBe(0);

    // Failure keeps dialog open with error message and does not invoke onDeleted
    flow.openConfirmation();
    const failed = await flow.confirmDelete(
      async () => {
        deleteCalls += 1;
        throw new Error('Server temporarily unavailable');
      },
      () => {
        deletedCallbackCalls += 1;
      },
    );
    expect(failed).toBe(false);
    expect(flow.getState()).toEqual({
      confirming: true,
      inFlight: false,
      error: 'Server temporarily unavailable',
    });
    expect(deletedCallbackCalls).toBe(0);

    // In-flight guard deduplicates concurrent Confirm clicks
    let resolveDelete!: () => void;
    const pendingPromise = new Promise<{ deleted: boolean }>((resolve) => {
      resolveDelete = () => resolve({ deleted: true });
    });
    const p1 = flow.confirmDelete(
      async () => {
        deleteCalls += 1;
        return pendingPromise;
      },
      () => {
        deletedCallbackCalls += 1;
      },
    );
    const p2 = flow.confirmDelete(
      async () => {
        deleteCalls += 1;
        return { deleted: true };
      },
      () => {
        deletedCallbackCalls += 1;
      },
    );

    expect(flow.getState().inFlight).toBe(true);
    // Cancel is ignored while request is in flight
    expect(flow.cancelConfirmation().inFlight).toBe(true);

    resolveDelete();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect([r1, r2]).toEqual([true, false]);
    expect(deleteCalls).toBe(2); // 1 failed + 1 succeeded
    expect(deletedCallbackCalls).toBe(1);
    expect(flow.getState()).toEqual({ confirming: false, inFlight: false, error: null });
  });
});
