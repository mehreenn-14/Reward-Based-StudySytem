import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import request from 'supertest';
import { InMemoryEconomyService } from '../src/economy/index.js';
import { createApp } from '../src/presentation/app.js';
import { ACCESS_TOKEN_COOKIE } from '../src/presentation/middleware/cookies.js';
import { createLocalJoseJwtVerifier } from '../src/presentation/middleware/jwt-verifier.js';
import { NoopReminderService } from '../src/reminder/index.js';
import { FixedClock } from '../src/shared/clock.js';
import {
  createTaskService,
  deriveTaskStatus,
  formatLocalDate,
} from '../src/task/index.js';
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

describe('S2 Task status derivation pure function (BR-002, BR-003, BR-006, ADR-003)', () => {
  it('derives Completed, Pending, and Overdue accurately across timezones at 23:59 vs local midnight', () => {
    // 2026-11-26 23:59 in Asia/Karachi (UTC+5) is 18:59 UTC
    const karachi2359 = new Date('2026-11-26T18:59:00.000Z');
    const karachiMidnight = new Date('2026-11-26T19:00:00.000Z');
    // 2026-11-26 23:59 in America/New_York (UTC-5 in Nov) is 2026-11-27 04:59 UTC
    const ny2359 = new Date('2026-11-27T04:59:00.000Z');
    const nyMidnight = new Date('2026-11-27T05:00:00.000Z');

    expect(formatLocalDate(karachi2359, 'Asia/Karachi')).toBe('2026-11-26');
    expect(formatLocalDate(karachiMidnight, 'Asia/Karachi')).toBe('2026-11-27');
    expect(formatLocalDate(karachiMidnight, 'America/New_York')).toBe('2026-11-26');
    expect(formatLocalDate(ny2359, 'America/New_York')).toBe('2026-11-26');
    expect(formatLocalDate(nyMidnight, 'America/New_York')).toBe('2026-11-27');

    // Target day 2026-11-26 in Asia/Karachi
    expect(deriveTaskStatus(false, '2026-11-26', formatLocalDate(karachi2359, 'Asia/Karachi'))).toBe(
      'Pending',
    );
    expect(
      deriveTaskStatus(false, '2026-11-26', formatLocalDate(karachiMidnight, 'Asia/Karachi')),
    ).toBe('Overdue');

    // Same target day 2026-11-26 in America/New_York
    expect(
      deriveTaskStatus(false, '2026-11-26', formatLocalDate(karachiMidnight, 'America/New_York')),
    ).toBe('Pending');
    expect(deriveTaskStatus(false, '2026-11-26', formatLocalDate(ny2359, 'America/New_York'))).toBe(
      'Pending',
    );
    expect(
      deriveTaskStatus(false, '2026-11-26', formatLocalDate(nyMidnight, 'America/New_York')),
    ).toBe('Overdue');

    // Completed always derives as Completed regardless of target_date
    expect(deriveTaskStatus(true, '2020-01-01', '2026-11-27')).toBe('Completed');
  });
});

describe('S2 Tasks API and Key Checks (FR-002, FR-003, BR-002, BR-003, BR-006, BR-014, BR-022, AC-002, AC-003)', () => {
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
    const economyService = new InMemoryEconomyService(clock);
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

    return { app, clock, userService, taskService };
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

  it('requires authentication, completed profile, and JSON content type on /api/tasks', async () => {
    const { app } = await buildTestApp();

    // Unauthenticated visitor blocked
    const unauth = await request(app).get('/api/tasks');
    expect(unauth.status).toBe(401);
    expect(unauth.body.code).toBe('UNAUTHORIZED');

    // Incomplete profile blocked with 409 PROFILE_INCOMPLETE
    const signUp = await request(app)
      .post('/api/auth/sign-up')
      .send({ email: 'incomplete@example.com', password: 'password123' });
    const cookie = getAccessCookie(signUp);

    const incompleteGet = await request(app).get('/api/tasks').set('Cookie', cookie);
    expect(incompleteGet.status).toBe(409);
    expect(incompleteGet.body.code).toBe('PROFILE_INCOMPLETE');

    const incompletePost = await request(app)
      .post('/api/tasks')
      .set('Cookie', cookie)
      .send({ title: 'Study', targetDate: '2026-11-26', priority: 'HIGH' });
    expect(incompletePost.status).toBe(409);
    expect(incompletePost.body.code).toBe('PROFILE_INCOMPLETE');

    // Non-JSON state-changing request rejected with 415
    const nonJson = await request(app)
      .post('/api/tasks')
      .set('Cookie', cookie)
      .set('Content-Type', 'text/plain')
      .send('title=Study');
    expect(nonJson.status).toBe(415);
    expect(nonJson.body.code).toBe('UNSUPPORTED_MEDIA_TYPE');
  });

  it('enforces title BVA (0, 1, 100, 101 chars), validates calendar dates and priority, and accepts past, present, and future dates (AC-002, FR-002)', async () => {
    const { app } = await buildTestApp(new FixedClock('2026-11-26T10:00:00.000Z'));
    const { cookie } = await createSignedInStudent(app, 'bva@example.com', 'TaskBva', 'UTC');

    // 0 characters rejected
    const len0 = await request(app)
      .post('/api/tasks')
      .set('Cookie', cookie)
      .send({ title: '', targetDate: '2026-11-26', priority: 'MEDIUM' });
    expect(len0.status).toBe(400);
    expect(len0.body.code).toBe('VALIDATION_ERROR');

    // Whitespace-only (trims to 0) rejected
    const spaces = await request(app)
      .post('/api/tasks')
      .set('Cookie', cookie)
      .send({ title: '    ', targetDate: '2026-11-26', priority: 'MEDIUM' });
    expect(spaces.status).toBe(400);
    expect(spaces.body.code).toBe('VALIDATION_ERROR');

    // 101 characters rejected
    const len101 = await request(app)
      .post('/api/tasks')
      .set('Cookie', cookie)
      .send({ title: 'a'.repeat(101), targetDate: '2026-11-26', priority: 'MEDIUM' });
    expect(len101.status).toBe(400);
    expect(len101.body.code).toBe('VALIDATION_ERROR');

    // Invalid calendar dates & timestamps rejected
    for (const badDate of ['2026-02-30', '2026-13-01', '2026-11-26T10:00:00Z', 'not-a-date']) {
      const badDateRes = await request(app)
        .post('/api/tasks')
        .set('Cookie', cookie)
        .send({ title: 'Valid title', targetDate: badDate, priority: 'LOW' });
      expect(badDateRes.status).toBe(400);
      expect(badDateRes.body.code).toBe('VALIDATION_ERROR');
    }

    // Invalid priority rejected
    const badPriority = await request(app)
      .post('/api/tasks')
      .set('Cookie', cookie)
      .send({ title: 'Valid title', targetDate: '2026-11-26', priority: 'URGENT' });
    expect(badPriority.status).toBe(400);
    expect(badPriority.body.code).toBe('VALIDATION_ERROR');

    // 1 character accepted (trimmed), past date accepted
    const len1Past = await request(app)
      .post('/api/tasks')
      .set('Cookie', cookie)
      .send({ title: '  X  ', targetDate: '2026-11-20', priority: 'LOW' });
    expect(len1Past.status).toBe(201);
    expect(len1Past.body.title).toBe('X');
    expect(len1Past.body.targetDate).toBe('2026-11-20');
    expect(len1Past.body.priority).toBe('LOW');
    expect(len1Past.body.isCompleted).toBe(false);
    expect(len1Past.body.status).toBe('Overdue');

    // 100 characters accepted, present date accepted (also supports target_date alias)
    const title100 = 'b'.repeat(100);
    const len100Present = await request(app)
      .post('/api/tasks')
      .set('Cookie', cookie)
      .send({ title: title100, target_date: '2026-11-26', priority: 'MEDIUM' });
    expect(len100Present.status).toBe(201);
    expect(len100Present.body.title).toBe(title100);
    expect(len100Present.body.targetDate).toBe('2026-11-26');
    expect(len100Present.body.status).toBe('Pending');

    // Future date accepted
    const future = await request(app)
      .post('/api/tasks')
      .set('Cookie', cookie)
      .send({ title: 'Future exam', targetDate: '2026-12-15', priority: 'HIGH' });
    expect(future.status).toBe(201);
    expect(future.body.targetDate).toBe('2026-12-15');
    expect(future.body.status).toBe('Pending');

    // GET /api/tasks returns tasks ordered newest target date first
    const listRes = await request(app).get('/api/tasks').set('Cookie', cookie);
    expect(listRes.status).toBe(200);
    expect(listRes.body.tasks.map((t: { targetDate: string }) => t.targetDate)).toEqual([
      '2026-12-15',
      '2026-11-26',
      '2026-11-20',
    ]);
  });

  it('allows priority change on Pending Task, rejects it on Overdue and completed Tasks, and allows target-date change on not-completed Tasks (AC-003, BR-006, BR-014, BR-022)', async () => {
    const { app } = await buildTestApp(new FixedClock('2026-11-26T10:00:00.000Z'));
    const { cookie } = await createSignedInStudent(app, 'edit@example.com', 'TaskEditor', 'UTC');

    // Create Pending task (today)
    const pendingRes = await request(app)
      .post('/api/tasks')
      .set('Cookie', cookie)
      .send({ title: 'Pending work', targetDate: '2026-11-26', priority: 'LOW' });
    expect(pendingRes.status).toBe(201);
    const pendingId: string = pendingRes.body.id;

    // Priority change on Pending Task is saved
    const changedPriority = await request(app)
      .patch(`/api/tasks/${pendingId}/priority`)
      .set('Cookie', cookie)
      .send({ priority: 'HIGH' });
    expect(changedPriority.status).toBe(200);
    expect(changedPriority.body.priority).toBe('HIGH');
    expect(changedPriority.body.status).toBe('Pending');

    // Create Overdue task (yesterday)
    const overdueRes = await request(app)
      .post('/api/tasks')
      .set('Cookie', cookie)
      .send({ title: 'Overdue work', targetDate: '2026-11-25', priority: 'MEDIUM' });
    expect(overdueRes.status).toBe(201);
    expect(overdueRes.body.status).toBe('Overdue');
    const overdueId: string = overdueRes.body.id;

    // Priority change on Overdue Task is rejected with 409
    const rejectedPriority = await request(app)
      .patch(`/api/tasks/${overdueId}/priority`)
      .set('Cookie', cookie)
      .send({ priority: 'HIGH' });
    expect(rejectedPriority.status).toBe(409);
    expect(rejectedPriority.body.code).toBe('TASK_NOT_PENDING');

    // Target date of Overdue (not-completed) Task can be changed to today or later -> becomes Pending
    const movedToFuture = await request(app)
      .patch(`/api/tasks/${overdueId}/target-date`)
      .set('Cookie', cookie)
      .send({ targetDate: '2026-11-28' });
    expect(movedToFuture.status).toBe(200);
    expect(movedToFuture.body.targetDate).toBe('2026-11-28');
    expect(movedToFuture.body.status).toBe('Pending');
    expect(movedToFuture.body.priority).toBe('MEDIUM');

    // Now that it is Pending by derivation, priority change succeeds
    const nowPendingPriority = await request(app)
      .patch(`/api/tasks/${overdueId}/priority`)
      .set('Cookie', cookie)
      .send({ priority: 'HIGH' });
    expect(nowPendingPriority.status).toBe(200);
    expect(nowPendingPriority.body.priority).toBe('HIGH');

    // Completed task (seeded directly in DB since completion endpoint is S3) rejects both edits
    await pool.query(`UPDATE tasks SET is_completed = true WHERE id = $1`, [pendingId]);

    const completedPriority = await request(app)
      .patch(`/api/tasks/${pendingId}/priority`)
      .set('Cookie', cookie)
      .send({ priority: 'LOW' });
    expect(completedPriority.status).toBe(409);
    expect(completedPriority.body.code).toBe('TASK_COMPLETED');

    const completedDate = await request(app)
      .patch(`/api/tasks/${pendingId}/target-date`)
      .set('Cookie', cookie)
      .send({ targetDate: '2026-12-01' });
    expect(completedDate.status).toBe(409);
    expect(completedDate.body.code).toBe('TASK_COMPLETED');
  });

  it('prevents editing any field other than priority and target_date (BR-022)', async () => {
    const { app } = await buildTestApp(new FixedClock('2026-11-26T10:00:00.000Z'));
    const { cookie } = await createSignedInStudent(app, 'immutable@example.com', 'Immutable', 'UTC');

    const created = await request(app)
      .post('/api/tasks')
      .set('Cookie', cookie)
      .send({ title: 'Original title', targetDate: '2026-11-27', priority: 'LOW' });
    expect(created.status).toBe(201);
    const taskId: string = created.body.id;

    // Generic update routes do not exist
    const patchGeneric = await request(app)
      .patch(`/api/tasks/${taskId}`)
      .set('Cookie', cookie)
      .send({ title: 'Tampered' });
    expect(patchGeneric.status).toBe(404);

    const putGeneric = await request(app)
      .put(`/api/tasks/${taskId}`)
      .set('Cookie', cookie)
      .send({ title: 'Tampered', targetDate: '2026-11-28', priority: 'HIGH' });
    expect(putGeneric.status).toBe(404);

    // Extra fields on /priority are rejected
    const extraOnPriority = await request(app)
      .patch(`/api/tasks/${taskId}/priority`)
      .set('Cookie', cookie)
      .send({ priority: 'HIGH', title: 'Tampered' });
    expect(extraOnPriority.status).toBe(400);
    expect(extraOnPriority.body.code).toBe('VALIDATION_ERROR');

    // Extra fields on /target-date are rejected
    const extraOnDate = await request(app)
      .patch(`/api/tasks/${taskId}/target-date`)
      .set('Cookie', cookie)
      .send({ targetDate: '2026-11-30', isCompleted: true });
    expect(extraOnDate.status).toBe(400);
    expect(extraOnDate.body.code).toBe('VALIDATION_ERROR');

    // Extra fields on POST /api/tasks (e.g. isCompleted / status) are rejected
    const extraOnCreate = await request(app)
      .post('/api/tasks')
      .set('Cookie', cookie)
      .send({
        title: 'Sneaky',
        targetDate: '2026-11-27',
        priority: 'HIGH',
        isCompleted: true,
      });
    expect(extraOnCreate.status).toBe(400);
    expect(extraOnCreate.body.code).toBe('VALIDATION_ERROR');

    // Original task remains completely untouched
    const listRes = await request(app).get('/api/tasks').set('Cookie', cookie);
    expect(listRes.body.tasks).toHaveLength(1);
    expect(listRes.body.tasks[0]).toMatchObject({
      id: taskId,
      title: 'Original title',
      targetDate: '2026-11-27',
      priority: 'LOW',
      isCompleted: false,
    });
  });

  it('prevents one Student from reading or changing another Student’s Task (404 TASK_NOT_FOUND)', async () => {
    const { app } = await buildTestApp(new FixedClock('2026-11-26T10:00:00.000Z'));
    const studentA = await createSignedInStudent(app, 'alice@example.com', 'AliceS2', 'UTC');
    const studentB = await createSignedInStudent(app, 'bob@example.com', 'BobS2', 'UTC');

    const taskA = await request(app)
      .post('/api/tasks')
      .set('Cookie', studentA.cookie)
      .send({ title: 'Alice private task', targetDate: '2026-11-27', priority: 'MEDIUM' });
    expect(taskA.status).toBe(201);
    const taskAId: string = taskA.body.id;

    // Student B cannot see Student A's task
    const listB = await request(app).get('/api/tasks').set('Cookie', studentB.cookie);
    expect(listB.status).toBe(200);
    expect(listB.body.tasks).toEqual([]);

    // Student B cannot change Student A's task priority -> 404
    const hijackPriority = await request(app)
      .patch(`/api/tasks/${taskAId}/priority`)
      .set('Cookie', studentB.cookie)
      .send({ priority: 'HIGH' });
    expect(hijackPriority.status).toBe(404);
    expect(hijackPriority.body.code).toBe('TASK_NOT_FOUND');

    // Student B cannot change Student A's task target date -> 404
    const hijackDate = await request(app)
      .patch(`/api/tasks/${taskAId}/target-date`)
      .set('Cookie', studentB.cookie)
      .send({ targetDate: '2026-12-01' });
    expect(hijackDate.status).toBe(404);
    expect(hijackDate.body.code).toBe('TASK_NOT_FOUND');

    // Non-UUID task id also returns 404 TASK_NOT_FOUND (never 500)
    const malformedId = await request(app)
      .patch('/api/tasks/not-a-uuid/priority')
      .set('Cookie', studentA.cookie)
      .send({ priority: 'HIGH' });
    expect(malformedId.status).toBe(404);
    expect(malformedId.body.code).toBe('TASK_NOT_FOUND');

    // Verify Student A's task is unchanged
    const listA = await request(app).get('/api/tasks').set('Cookie', studentA.cookie);
    expect(listA.body.tasks[0]).toMatchObject({
      id: taskAId,
      title: 'Alice private task',
      targetDate: '2026-11-27',
      priority: 'MEDIUM',
    });
  });

  it('keeps a Task Pending at 23:59 local time and turns Overdue after local midnight across two timezones (FixedClock, ADR-003)', async () => {
    // 2026-11-26T18:59:00Z = 23:59 in Asia/Karachi (UTC+5), 13:59 in America/New_York (UTC-5)
    const clock = new FixedClock('2026-11-26T18:59:00.000Z');
    const { app } = await buildTestApp(clock);

    const karachiStudent = await createSignedInStudent(
      app,
      'karachi@example.com',
      'KarachiStu',
      'Asia/Karachi',
    );
    const nyStudent = await createSignedInStudent(
      app,
      'ny@example.com',
      'NewYorkStu',
      'America/New_York',
    );

    // Both students create a task targeting 2026-11-26
    const karachiTask = await request(app)
      .post('/api/tasks')
      .set('Cookie', karachiStudent.cookie)
      .send({ title: 'Karachi task', targetDate: '2026-11-26', priority: 'LOW' });
    expect(karachiTask.status).toBe(201);
    expect(karachiTask.body.status).toBe('Pending');

    const nyTask = await request(app)
      .post('/api/tasks')
      .set('Cookie', nyStudent.cookie)
      .send({ title: 'New York task', targetDate: '2026-11-26', priority: 'LOW' });
    expect(nyTask.status).toBe(201);
    expect(nyTask.body.status).toBe('Pending');

    // At 23:59 Karachi time, Karachi student can still change priority
    const karachiBeforeMidnight = await request(app)
      .patch(`/api/tasks/${karachiTask.body.id}/priority`)
      .set('Cookie', karachiStudent.cookie)
      .send({ priority: 'MEDIUM' });
    expect(karachiBeforeMidnight.status).toBe(200);
    expect(karachiBeforeMidnight.body.status).toBe('Pending');
    expect(karachiBeforeMidnight.body.priority).toBe('MEDIUM');

    // Advance 1 minute to 2026-11-26T19:00:00Z (00:00 on Nov 27 in Karachi, 14:00 on Nov 26 in NY)
    clock.advanceMinutes(1);

    // Karachi task is now Overdue and priority change is rejected
    const karachiListAfterMidnight = await request(app)
      .get('/api/tasks')
      .set('Cookie', karachiStudent.cookie);
    expect(karachiListAfterMidnight.body.tasks[0].status).toBe('Overdue');

    const karachiAfterMidnight = await request(app)
      .patch(`/api/tasks/${karachiTask.body.id}/priority`)
      .set('Cookie', karachiStudent.cookie)
      .send({ priority: 'HIGH' });
    expect(karachiAfterMidnight.status).toBe(409);
    expect(karachiAfterMidnight.body.code).toBe('TASK_NOT_PENDING');

    // At the exact same instant, New York task is still Pending
    const nyListMidday = await request(app).get('/api/tasks').set('Cookie', nyStudent.cookie);
    expect(nyListMidday.body.tasks[0].status).toBe('Pending');

    // Advance clock to 2026-11-27T04:59:00Z (23:59 on Nov 26 in America/New_York)
    clock.set('2026-11-27T04:59:00.000Z');
    const nyCookieFresh = await signInFreshCookie(app, 'ny@example.com');

    // Still Pending at 23:59 local time in New York -> priority change succeeds
    const nyBeforeMidnight = await request(app)
      .patch(`/api/tasks/${nyTask.body.id}/priority`)
      .set('Cookie', nyCookieFresh)
      .send({ priority: 'HIGH' });
    expect(nyBeforeMidnight.status).toBe(200);
    expect(nyBeforeMidnight.body.status).toBe('Pending');
    expect(nyBeforeMidnight.body.priority).toBe('HIGH');

    // Advance 1 minute to 2026-11-27T05:00:00Z (00:00 on Nov 27 in America/New_York)
    clock.advanceMinutes(1);

    const nyListAfterMidnight = await request(app)
      .get('/api/tasks')
      .set('Cookie', nyCookieFresh);
    expect(nyListAfterMidnight.body.tasks[0].status).toBe('Overdue');

    const nyAfterMidnight = await request(app)
      .patch(`/api/tasks/${nyTask.body.id}/priority`)
      .set('Cookie', nyCookieFresh)
      .send({ priority: 'LOW' });
    expect(nyAfterMidnight.status).toBe(409);
    expect(nyAfterMidnight.body.code).toBe('TASK_NOT_PENDING');
  });
});
