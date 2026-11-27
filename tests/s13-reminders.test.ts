import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import request from 'supertest';
import { createTransactionManager, type TransactionManager } from '../src/data-access/tx.js';
import { InMemoryEconomyService } from '../src/economy/index.js';
import { createApp } from '../src/presentation/app.js';
import { ACCESS_TOKEN_COOKIE } from '../src/presentation/middleware/cookies.js';
import { createLocalJoseJwtVerifier } from '../src/presentation/middleware/jwt-verifier.js';
import {
  runReminderWorkerStartup,
  runReminderWorkerTick,
} from '../src/presentation/workers/reminder.worker.js';
import {
  BREVO_SEND_ENDPOINT,
  BrevoEmailService,
  ConsoleEmailService,
  createReminderService,
  EmailSendError,
  FakeEmailService,
  resolveLocalDateTimeToUtc,
  type PgReminderService,
} from '../src/reminder/index.js';
import { FixedClock } from '../src/shared/clock.js';
import { DOMAIN_CONFIG } from '../src/shared/config.js';
import type { Tx } from '../src/shared/types.js';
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

class TrackingTransactionManager implements TransactionManager {
  activeTransactions = 0;
  private readonly inner: TransactionManager;

  constructor(pool: Pool) {
    this.inner = createTransactionManager(pool);
  }

  async run<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    this.activeTransactions += 1;
    try {
      return await this.inner.run(fn);
    } finally {
      this.activeTransactions -= 1;
    }
  }
}

describe('S13 Email Reminders Key Checks (FR-011, BR-020, AC-011, AC-021, ADR-001, ADR-003, ADR-005)', () => {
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

  async function buildTestApp(options?: {
    clock?: FixedClock;
    emailService?: FakeEmailService;
    txManager?: TrackingTransactionManager;
    wrapReminderService?: (real: PgReminderService) => PgReminderService;
  }) {
    const clock = options?.clock ?? new FixedClock('2026-11-27T08:00:00.000Z');
    const emailService = options?.emailService ?? new FakeEmailService();
    const txManager = options?.txManager ?? new TrackingTransactionManager(pool);

    const realReminderService = createReminderService({
      pool,
      emailService,
      clock,
      txManager,
    });
    const reminderService = options?.wrapReminderService
      ? options.wrapReminderService(realReminderService)
      : realReminderService;

    const authGateway = await FakeAuthGateway.create({ clock });
    const economyService = new InMemoryEconomyService(clock);
    const userService = createUserService({
      pool,
      economyService,
      reminderService,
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
      reminderService,
      jwtVerifier,
    });

    return {
      app,
      clock,
      emailService,
      txManager,
      reminderService,
      userService,
      authGateway,
    };
  }

  async function createSignedInStudent(
    app: ReturnType<typeof createApp>,
    email: string,
    displayName: string,
    timezone = 'UTC',
  ): Promise<{ cookie: string; userId: string; email: string }> {
    const signUpRes = await request(app)
      .post('/api/auth/sign-up')
      .set('Content-Type', 'application/json')
      .send({ email, password: 'Password123!' });
    expect(signUpRes.status).toBe(201);
    const cookie = getAccessCookie(signUpRes);

    const setupRes = await request(app)
      .post('/api/profile/setup')
      .set('Cookie', cookie)
      .set('Content-Type', 'application/json')
      .send({ displayName, timezone });
    expect(setupRes.status).toBe(200);

    return { cookie, userId: (setupRes.body as { id: string }).id, email };
  }

  it('validates message length BVA (0, 1, 100, 101 chars), rejects past one-off, and rejects unknown fields (BR-020, AC-021)', async () => {
    const clock = new FixedClock('2026-11-27T08:00:00.000Z');
    const { app } = await buildTestApp({ clock });
    const student = await createSignedInStudent(app, 'bva@example.com', 'BvaStudent', 'UTC');

    expect(DOMAIN_CONFIG.REMINDER_MESSAGE_MIN_LENGTH).toBe(1);
    expect(DOMAIN_CONFIG.REMINDER_MESSAGE_MAX_LENGTH).toBe(100);

    // 0 chars & whitespace-only rejected
    for (const msg of ['', '   ', '\t\n']) {
      const res = await request(app)
        .post('/api/reminders')
        .set('Cookie', student.cookie)
        .set('Content-Type', 'application/json')
        .send({ kind: 'DAILY', localTime: '09:00', message: msg });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
    }

    // 101 chars rejected
    const len101 = await request(app)
      .post('/api/reminders')
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({ kind: 'DAILY', localTime: '09:00', message: 'a'.repeat(101) });
    expect(len101.status).toBe(400);
    expect(len101.body.code).toBe('VALIDATION_ERROR');

    // 1 char accepted
    const len1 = await request(app)
      .post('/api/reminders')
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({ kind: 'DAILY', localTime: '09:00', message: 'A' });
    expect(len1.status).toBe(201);
    expect(len1.body.message).toBe('A');

    // 100 chars (with surrounding whitespace trimmed to 100) accepted
    const exact100 = 'b'.repeat(100);
    const len100 = await request(app)
      .post('/api/reminders')
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({ kind: 'ONE_OFF', localDate: '2026-11-27', localTime: '09:00', message: `  ${exact100}  ` });
    expect(len100.status).toBe(201);
    expect(len100.body.message).toBe(exact100);
    const scheduleId = len100.body.id as string;

    // One-off in the past or at exact current instant rejected
    for (const past of [
      { localDate: '2026-11-26', localTime: '23:59' },
      { localDate: '2026-11-27', localTime: '07:59' },
      { localDate: '2026-11-27', localTime: '08:00' },
    ]) {
      const res = await request(app)
        .post('/api/reminders')
        .set('Cookie', student.cookie)
        .set('Content-Type', 'application/json')
        .send({ kind: 'ONE_OFF', ...past, message: 'Too late' });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
    }

    // DAILY with localDate rejected; ONE_OFF without localDate rejected
    const dailyWithDate = await request(app)
      .post('/api/reminders')
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({ kind: 'DAILY', localDate: '2026-11-28', localTime: '09:00', message: 'Bad daily' });
    expect(dailyWithDate.status).toBe(400);

    const oneOffNoDate = await request(app)
      .post('/api/reminders')
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({ kind: 'ONE_OFF', localTime: '09:00', message: 'Missing date' });
    expect(oneOffNoDate.status).toBe(400);

    // Unknown fields rejected on POST, DELETE, and POST /notices
    const unknownCreate = await request(app)
      .post('/api/reminders')
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({ kind: 'DAILY', localTime: '10:00', message: 'Valid', taskId: 'not-allowed' });
    expect(unknownCreate.status).toBe(400);
    expect(unknownCreate.body.code).toBe('VALIDATION_ERROR');

    const unknownNotices = await request(app)
      .post('/api/reminders/notices')
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({ extra: true });
    expect(unknownNotices.status).toBe(400);
    expect(unknownNotices.body.code).toBe('VALIDATION_ERROR');

    const unknownDelete = await request(app)
      .delete(`/api/reminders/${scheduleId}`)
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({ force: true });
    expect(unknownDelete.status).toBe(400);
    expect(unknownDelete.body.code).toBe('VALIDATION_ERROR');
  });

  it('rejects the 11th schedule (including under concurrent requests) and allows creating again after deleting one (BR-020, AC-021)', async () => {
    const { app } = await buildTestApp();
    const student = await createSignedInStudent(app, 'limit@example.com', 'LimitStudent', 'UTC');

    const ids: string[] = [];
    for (let i = 1; i <= 9; i += 1) {
      const res = await request(app)
        .post('/api/reminders')
        .set('Cookie', student.cookie)
        .set('Content-Type', 'application/json')
        .send({ kind: 'DAILY', localTime: `0${i}:00`, message: `Reminder ${i}` });
      expect(res.status).toBe(201);
      ids.push(res.body.id as string);
    }

    // Two concurrent requests racing for the 10th slot: exactly one succeeds and one gets 409
    const [race1, race2] = await Promise.all([
      request(app)
        .post('/api/reminders')
        .set('Cookie', student.cookie)
        .set('Content-Type', 'application/json')
        .send({ kind: 'DAILY', localTime: '10:00', message: 'Race A' }),
      request(app)
        .post('/api/reminders')
        .set('Cookie', student.cookie)
        .set('Content-Type', 'application/json')
        .send({ kind: 'DAILY', localTime: '11:00', message: 'Race B' }),
    ]);
    const raceStatuses = [race1.status, race2.status].sort((a, b) => a - b);
    expect(raceStatuses).toEqual([201, 409]);

    const rejected = race1.status === 409 ? race1 : race2;
    expect(rejected.body.code).toBe('REMINDER_LIMIT_REACHED');

    // Sequential 11th rejected
    const eleventh = await request(app)
      .post('/api/reminders')
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({ kind: 'DAILY', localTime: '12:00', message: 'Eleventh' });
    expect(eleventh.status).toBe(409);
    expect(eleventh.body.code).toBe('REMINDER_LIMIT_REACHED');

    // Deleting one makes room again
    const del = await request(app)
      .delete(`/api/reminders/${ids[0]!}`)
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({});
    expect(del.status).toBe(204);

    const afterDelete = await request(app)
      .post('/api/reminders')
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({ kind: 'DAILY', localTime: '12:00', message: 'Replacement' });
    expect(afterDelete.status).toBe(201);
  });

  it('queues only the next occurrence on creation and expands daily schedules exactly once even on duplicate sweep (ADR-005)', async () => {
    const clock = new FixedClock('2026-11-27T08:00:00.000Z');
    const { app, emailService, reminderService } = await buildTestApp({ clock });
    const student = await createSignedInStudent(app, 'roll@example.com', 'RollStudent', 'UTC');

    // Daily reminder at 09:00 -> queues only today 09:00Z
    const dailyRes = await request(app)
      .post('/api/reminders')
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({ kind: 'DAILY', localTime: '09:00', message: 'Daily study check' });
    expect(dailyRes.status).toBe(201);
    const dailyId = dailyRes.body.id as string;
    expect(dailyRes.body.nextDueAt).toBe('2026-11-27T09:00:00.000Z');

    // One-off reminder -> queues only 1 row
    const oneOffRes = await request(app)
      .post('/api/reminders')
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({
        kind: 'ONE_OFF',
        localDate: '2026-11-28',
        localTime: '14:00',
        message: 'Exam prep',
      });
    expect(oneOffRes.status).toBe(201);
    const oneOffId = oneOffRes.body.id as string;

    const initialDailyRows = await pool.query<{ due_at: Date; idempotency_key: string; state: string }>(
      `SELECT due_at, idempotency_key, state FROM scheduled_reminders WHERE schedule_id = $1`,
      [dailyId],
    );
    expect(initialDailyRows.rows).toHaveLength(1);
    expect(initialDailyRows.rows[0]!.due_at.toISOString()).toBe('2026-11-27T09:00:00.000Z');
    expect(initialDailyRows.rows[0]!.idempotency_key).toBe(
      `reminder:${dailyId}:2026-11-27T09:00:00.000Z`,
    );

    const initialOneOffRows = await pool.query<{ id: string }>(
      `SELECT id FROM scheduled_reminders WHERE schedule_id = $1`,
      [oneOffId],
    );
    expect(initialOneOffRows.rows).toHaveLength(1);

    // Advance to 09:00Z and process: today's row becomes SENT and tomorrow's row is inserted once
    clock.set('2026-11-27T09:00:00.000Z');
    const tick = await runReminderWorkerTick(reminderService);
    expect(tick.sent).toBe(1);
    expect(emailService.sent).toHaveLength(1);

    const afterSendRows = await pool.query<{ due_at: Date; state: string; idempotency_key: string }>(
      `SELECT due_at, state, idempotency_key
       FROM scheduled_reminders
       WHERE schedule_id = $1
       ORDER BY due_at ASC`,
      [dailyId],
    );
    expect(afterSendRows.rows).toHaveLength(2);
    expect(afterSendRows.rows[0]!.state).toBe('SENT');
    expect(afterSendRows.rows[1]!.state).toBe('SCHEDULED');
    expect(afterSendRows.rows[1]!.due_at.toISOString()).toBe('2026-11-28T09:00:00.000Z');

    // Running duplicate insert with the same idempotency_key changes nothing
    const dupAttempt = await pool.query(
      `INSERT INTO scheduled_reminders (user_id, schedule_id, due_at, state, next_attempt_at, idempotency_key)
       VALUES ($1, $2, '2026-11-28T09:00:00.000Z', 'SCHEDULED', '2026-11-28T09:00:00.000Z', $3)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING id`,
      [student.userId, dailyId, `reminder:${dailyId}:2026-11-28T09:00:00.000Z`],
    );
    expect(dupAttempt.rows).toHaveLength(0);

    // Delete the SCHEDULED row to simulate missing expansion, then run startup sweep twice:
    // inserts exactly 1 row on the first run and 0 on the second
    await pool.query(
      `DELETE FROM scheduled_reminders WHERE schedule_id = $1 AND state = 'SCHEDULED'`,
      [dailyId],
    );
    expect(await runReminderWorkerStartup(reminderService)).toBe(1);
    expect(await runReminderWorkerStartup(reminderService)).toBe(0);

    const afterSweepRows = await pool.query<{ due_at: Date; state: string }>(
      `SELECT due_at, state FROM scheduled_reminders WHERE schedule_id = $1 AND state = 'SCHEDULED'`,
      [dailyId],
    );
    expect(afterSweepRows.rows).toHaveLength(1);
    expect(afterSweepRows.rows[0]!.due_at.toISOString()).toBe('2026-11-28T09:00:00.000Z');
  });

  it('sends one email to registered address, prevents duplicate sends across two concurrent workers, and reaps expired leases (AC-011, ADR-005)', async () => {
    const clock = new FixedClock('2026-11-27T08:00:00.000Z');
    const emailService = new FakeEmailService();
    const { app, reminderService } = await buildTestApp({ clock, emailService });
    const student = await createSignedInStudent(app, 'worker@example.com', 'WorkerStudent', 'UTC');

    const created = await request(app)
      .post('/api/reminders')
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({
        kind: 'ONE_OFF',
        localDate: '2026-11-27',
        localTime: '08:30',
        message: 'Time to practice algorithms',
      });
    expect(created.status).toBe(201);
    const scheduleId = created.body.id as string;

    // Hold the first send open while a second worker ticks concurrently
    let releaseFirstSend!: () => void;
    let firstSendStarted!: () => void;
    const firstStartedPromise = new Promise<void>((resolve) => {
      firstSendStarted = resolve;
    });
    const firstSendGate = new Promise<void>((resolve) => {
      releaseFirstSend = resolve;
    });

    emailService.setOnSendHook(async () => {
      firstSendStarted();
      await firstSendGate;
    });

    clock.set('2026-11-27T08:30:00.000Z');
    const worker1 = runReminderWorkerTick(reminderService);
    await firstStartedPromise;

    // Worker 2 runs while worker 1 is mid-send (row is SENDING with active lease)
    const worker2Result = await runReminderWorkerTick(reminderService);
    expect(worker2Result.claimed).toBe(0);
    expect(worker2Result.sent).toBe(0);

    releaseFirstSend();
    const worker1Result = await worker1;
    expect(worker1Result.claimed).toBe(1);
    expect(worker1Result.sent).toBe(1);

    // Exactly one email delivered to the Student's registered address
    expect(emailService.sent).toHaveLength(1);
    expect(emailService.sent[0]!.to).toBe('worker@example.com');
    expect(emailService.sent[0]!.text).toBe('Time to practice algorithms');
    expect(emailService.sent[0]!.idempotencyKey).toBe(
      `reminder:${scheduleId}:2026-11-27T08:30:00.000Z`,
    );

    const dbRow = await pool.query<{ state: string; lease_expires_at: Date | null }>(
      `SELECT state, lease_expires_at FROM scheduled_reminders WHERE schedule_id = $1`,
      [scheduleId],
    );
    expect(dbRow.rows[0]!.state).toBe('SENT');
    expect(dbRow.rows[0]!.lease_expires_at).toBeNull();

    // Test expired-lease reaper: simulate a crashed worker leaving a row in SENDING
    emailService.setOnSendHook(null);
    const crashed = await request(app)
      .post('/api/reminders')
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({
        kind: 'ONE_OFF',
        localDate: '2026-11-27',
        localTime: '09:00',
        message: 'Crash recovery test',
      });
    expect(crashed.status).toBe(201);
    const crashedScheduleId = crashed.body.id as string;

    await pool.query(
      `UPDATE scheduled_reminders
       SET state = 'SENDING', lease_expires_at = '2026-11-27T09:02:00.000Z'
       WHERE schedule_id = $1`,
      [crashedScheduleId],
    );

    // Before lease expiry (09:01): reaper does not touch it
    clock.set('2026-11-27T09:01:00.000Z');
    const beforeExpiry = await runReminderWorkerTick(reminderService);
    expect(beforeExpiry.reaped).toBe(0);
    expect(beforeExpiry.sent).toBe(0);

    // At lease expiry (09:02): reaper returns it to SCHEDULED and the same tick sends it
    clock.set('2026-11-27T09:02:00.000Z');
    const afterExpiry = await runReminderWorkerTick(reminderService);
    expect(afterExpiry.reaped).toBe(1);
    expect(afterExpiry.sent).toBe(1);
    expect(emailService.sent).toHaveLength(2);
  });

  it('marks a row more than 1 hour late as EXPIRED without sending and still queues the next daily row (ADR-005)', async () => {
    const clock = new FixedClock('2026-11-27T08:00:00.000Z');
    const { app, emailService, reminderService } = await buildTestApp({ clock });
    const student = await createSignedInStudent(app, 'late@example.com', 'LateStudent', 'UTC');

    const dailyRes = await request(app)
      .post('/api/reminders')
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({ kind: 'DAILY', localTime: '09:00', message: 'Expired daily check' });
    expect(dailyRes.status).toBe(201);
    const dailyId = dailyRes.body.id as string;

    const exactBoundaryRes = await request(app)
      .post('/api/reminders')
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({
        kind: 'ONE_OFF',
        localDate: '2026-11-27',
        localTime: '09:01',
        message: 'Exactly 60 minutes late is still sent',
      });
    expect(exactBoundaryRes.status).toBe(201);

    // At 10:01:00Z:
    // - 09:00Z row is 61 minutes late (> 1 hour) -> EXPIRED, not sent, next day 2026-11-28T09:00Z queued
    // - 09:01Z row is exactly 60 minutes late (not > 1 hour) -> SENT
    clock.set('2026-11-27T10:01:00.000Z');
    const result = await runReminderWorkerTick(reminderService);
    expect(result.expired).toBe(1);
    expect(result.sent).toBe(1);
    expect(emailService.sent).toHaveLength(1);
    expect(emailService.sent[0]!.text).toBe('Exactly 60 minutes late is still sent');

    const dailyRows = await pool.query<{ due_at: Date; state: string }>(
      `SELECT due_at, state FROM scheduled_reminders WHERE schedule_id = $1 ORDER BY due_at ASC`,
      [dailyId],
    );
    expect(dailyRows.rows).toHaveLength(2);
    expect(dailyRows.rows[0]!.state).toBe('EXPIRED');
    expect(dailyRows.rows[1]!.state).toBe('SCHEDULED');
    expect(dailyRows.rows[1]!.due_at.toISOString()).toBe('2026-11-28T09:00:00.000Z');
  });

  it('retries transient failures at 1, 5, and 30 minutes before FAILED_PERMANENT, skips retries on permanent errors, writes system_alerts, shows notice once, and supports requeue (ADR-005)', async () => {
    const clock = new FixedClock('2026-11-27T08:00:00.000Z');
    const emailService = new FakeEmailService();
    const { app, reminderService } = await buildTestApp({ clock, emailService });
    const student = await createSignedInStudent(app, 'retry@example.com', 'RetryStudent', 'UTC');
    const otherStudent = await createSignedInStudent(app, 'other@example.com', 'OtherStudent', 'UTC');

    // 1. Transient failure path: 4 total attempts (initial + retries at +1m, +5m, +30m)
    const transientRes = await request(app)
      .post('/api/reminders')
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({ kind: 'DAILY', localTime: '09:00', message: 'Transient retry reminder' });
    expect(transientRes.status).toBe(201);
    const transientScheduleId = transientRes.body.id as string;

    for (let i = 0; i < 4; i += 1) {
      emailService.queueError(new EmailSendError(`Transient outage #${i + 1}`, { permanent: false }));
    }

    // Attempt 1 at 09:00 -> scheduled for +1 min (09:01)
    clock.set('2026-11-27T09:00:00.000Z');
    expect((await runReminderWorkerTick(reminderService)).retried).toBe(1);
    let row = (
      await pool.query<{ id: string; state: string; attempts: number; next_attempt_at: Date; last_error: string }>(
        `SELECT id, state, attempts, next_attempt_at, last_error FROM scheduled_reminders WHERE schedule_id = $1`,
        [transientScheduleId],
      )
    ).rows[0]!;
    const transientRowId = row.id;
    expect(row.state).toBe('SCHEDULED');
    expect(row.attempts).toBe(1);
    expect(row.next_attempt_at.toISOString()).toBe('2026-11-27T09:01:00.000Z');
    expect(row.last_error).toContain('Transient outage #1');

    // 1 second before +1m: not claimed yet
    clock.set('2026-11-27T09:00:59.000Z');
    expect((await runReminderWorkerTick(reminderService)).claimed).toBe(0);

    // Attempt 2 (retry 1) at 09:01 -> scheduled for +5 min (09:06)
    clock.set('2026-11-27T09:01:00.000Z');
    expect((await runReminderWorkerTick(reminderService)).retried).toBe(1);
    row = (
      await pool.query<{ id: string; state: string; attempts: number; next_attempt_at: Date; last_error: string }>(
        `SELECT id, state, attempts, next_attempt_at, last_error FROM scheduled_reminders WHERE id = $1`,
        [transientRowId],
      )
    ).rows[0]!;
    expect(row.state).toBe('SCHEDULED');
    expect(row.attempts).toBe(2);
    expect(row.next_attempt_at.toISOString()).toBe('2026-11-27T09:06:00.000Z');

    // Attempt 3 (retry 2) at 09:06 -> scheduled for +30 min (09:36)
    clock.set('2026-11-27T09:06:00.000Z');
    expect((await runReminderWorkerTick(reminderService)).retried).toBe(1);
    row = (
      await pool.query<{ id: string; state: string; attempts: number; next_attempt_at: Date; last_error: string }>(
        `SELECT id, state, attempts, next_attempt_at, last_error FROM scheduled_reminders WHERE id = $1`,
        [transientRowId],
      )
    ).rows[0]!;
    expect(row.state).toBe('SCHEDULED');
    expect(row.attempts).toBe(3);
    expect(row.next_attempt_at.toISOString()).toBe('2026-11-27T09:36:00.000Z');

    // Attempt 4 (retry 3) at 09:36 -> FAILED_PERMANENT + system_alerts row + next daily occurrence queued
    clock.set('2026-11-27T09:36:00.000Z');
    expect((await runReminderWorkerTick(reminderService)).failedPermanent).toBe(1);
    row = (
      await pool.query<{ id: string; state: string; attempts: number; next_attempt_at: Date; last_error: string }>(
        `SELECT id, state, attempts, next_attempt_at, last_error FROM scheduled_reminders WHERE id = $1`,
        [transientRowId],
      )
    ).rows[0]!;
    expect(row.state).toBe('FAILED_PERMANENT');
    expect(row.attempts).toBe(4);

    // Next daily row inserted for tomorrow
    const dailyNext = await pool.query<{ due_at: Date; state: string }>(
      `SELECT due_at, state FROM scheduled_reminders WHERE schedule_id = $1 AND state = 'SCHEDULED'`,
      [transientScheduleId],
    );
    expect(dailyNext.rows).toHaveLength(1);
    expect(dailyNext.rows[0]!.due_at.toISOString()).toBe('2026-11-28T09:00:00.000Z');

    // 2. Permanent provider error skips retries immediately on attempt 1
    // (Re-sign in because the clock advanced past the 1-hour JWT access-token TTL.)
    const freshSignIn = await request(app)
      .post('/api/auth/sign-in')
      .set('Content-Type', 'application/json')
      .send({ email: 'retry@example.com', password: 'Password123!' });
    expect(freshSignIn.status).toBe(200);
    const freshCookie = getAccessCookie(freshSignIn);

    const otherFreshSignIn = await request(app)
      .post('/api/auth/sign-in')
      .set('Content-Type', 'application/json')
      .send({ email: 'other@example.com', password: 'Password123!' });
    expect(otherFreshSignIn.status).toBe(200);
    const otherFreshCookie = getAccessCookie(otherFreshSignIn);

    const permRes = await request(app)
      .post('/api/reminders')
      .set('Cookie', freshCookie)
      .set('Content-Type', 'application/json')
      .send({
        kind: 'ONE_OFF',
        localDate: '2026-11-27',
        localTime: '10:00',
        message: 'Permanent error reminder',
      });
    expect(permRes.status).toBe(201);
    const permScheduleId = permRes.body.id as string;

    emailService.queueError(new EmailSendError('Invalid recipient address', { permanent: true, statusCode: 400 }));
    clock.set('2026-11-27T10:00:00.000Z');
    const permTick = await runReminderWorkerTick(reminderService);
    expect(permTick.retried).toBe(0);
    expect(permTick.failedPermanent).toBe(1);

    const permRow = (
      await pool.query<{ id: string; state: string; attempts: number }>(
        `SELECT id, state, attempts FROM scheduled_reminders WHERE schedule_id = $1`,
        [permScheduleId],
      )
    ).rows[0]!;
    expect(permRow.state).toBe('FAILED_PERMANENT');
    expect(permRow.attempts).toBe(1);

    // Verify system_alerts rows exist and contain no raw email address
    const alerts = await reminderService.listAlerts();
    expect(alerts).toHaveLength(2);
    expect(alerts.every((a) => a.kind === 'REMINDER_FAILED_PERMANENT')).toBe(true);
    expect(alerts.every((a) => !a.detail.includes('retry@example.com'))).toBe(true);

    // Public recordAlert works for external callers
    const customAlert = await reminderService.recordAlert('SCHEDULER_WALLET_SKIPPED', { count: 1 });
    expect(customAlert.kind).toBe('SCHEDULER_WALLET_SKIPPED');

    // Another Student does NOT see this Student's failure notices
    const otherNotices = await request(app)
      .post('/api/reminders/notices')
      .set('Cookie', otherFreshCookie)
      .set('Content-Type', 'application/json')
      .send({});
    expect(otherNotices.status).toBe(200);
    expect(otherNotices.body.notices).toEqual([]);

    // Student sees both failure notices exactly once
    const firstNotices = await request(app)
      .post('/api/reminders/notices')
      .set('Cookie', freshCookie)
      .set('Content-Type', 'application/json')
      .send({});
    expect(firstNotices.status).toBe(200);
    expect(firstNotices.body.notices).toHaveLength(2);
    const messages = (firstNotices.body.notices as Array<{ message: string }>).map((n) => n.message);
    expect(messages).toContain('Transient retry reminder');
    expect(messages).toContain('Permanent error reminder');

    // Second call returns empty because student_notified_at is now set
    const secondNotices = await request(app)
      .post('/api/reminders/notices')
      .set('Cookie', freshCookie)
      .set('Content-Type', 'application/json')
      .send({});
    expect(secondNotices.status).toBe(200);
    expect(secondNotices.body.notices).toEqual([]);

    // Operator requeue resets attempts and state to SCHEDULED and allows delivery on next tick
    clock.set('2026-11-27T12:00:00.000Z');
    expect(await reminderService.requeueReminder(permRow.id)).toBe(true);
    const requeued = (
      await pool.query<{ state: string; attempts: number }>(
        `SELECT state, attempts FROM scheduled_reminders WHERE id = $1`,
        [permRow.id],
      )
    ).rows[0]!;
    expect(requeued.state).toBe('SCHEDULED');
    expect(requeued.attempts).toBe(0);

    const requeueTick = await runReminderWorkerTick(reminderService);
    expect(requeueTick.sent).toBe(1);
    expect(emailService.sent).toHaveLength(1);
    expect(emailService.sent[0]!.text).toBe('Permanent error reminder');
  });

  it('never sends an email while a database transaction is open (ADR-001, ADR-005)', async () => {
    const clock = new FixedClock('2026-11-27T08:00:00.000Z');
    const txManager = new TrackingTransactionManager(pool);
    const emailService = new FakeEmailService();
    const { app, reminderService } = await buildTestApp({ clock, emailService, txManager });
    const student = await createSignedInStudent(app, 'notx@example.com', 'NoTxStudent', 'UTC');

    await request(app)
      .post('/api/reminders')
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({
        kind: 'ONE_OFF',
        localDate: '2026-11-27',
        localTime: '08:15',
        message: 'Check outside transaction',
      })
      .expect(201);

    let observedActiveTx = -1;
    let observedIdleInTx = -1;

    emailService.setOnSendHook(async () => {
      observedActiveTx = txManager.activeTransactions;
      const stat = await pool.query<{ count: number }>(
        `SELECT COUNT(*)::int AS count
         FROM pg_stat_activity
         WHERE datname = current_database()
           AND state = 'idle in transaction'`,
      );
      observedIdleInTx = stat.rows[0]?.count ?? -1;
    });

    clock.set('2026-11-27T08:15:00.000Z');
    const tick = await runReminderWorkerTick(reminderService);
    expect(tick.sent).toBe(1);
    expect(observedActiveTx).toBe(0);
    expect(observedIdleInTx).toBe(0);
  });

  it('reschedules reminders on timezone change and rolls back both timezone and reminders if rescheduling fails (ADR-003, ADR-005)', async () => {
    const clock = new FixedClock('2026-11-27T08:00:00.000Z');
    let failReschedule = false;

    const { app } = await buildTestApp({
      clock,
      wrapReminderService(real) {
        return new Proxy(real, {
          get(target, prop, receiver) {
            if (prop === 'rescheduleForTimezoneChange') {
              return async (tx: Tx, userId: string, newTimezone: string) => {
                await target.rescheduleForTimezoneChange(tx, userId, newTimezone);
                if (failReschedule) {
                  throw new Error('Simulated reschedule failure after DB writes');
                }
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        });
      },
    });

    const student = await createSignedInStudent(app, 'tzrem@example.com', 'TzRemStudent', 'UTC');

    // Create DAILY (10:00) and ONE_OFF (2026-11-28 10:00) in UTC
    const dailyRes = await request(app)
      .post('/api/reminders')
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({ kind: 'DAILY', localTime: '10:00', message: 'Daily 10am' });
    expect(dailyRes.status).toBe(201);
    expect(dailyRes.body.nextDueAt).toBe('2026-11-27T10:00:00.000Z');
    const dailyId = dailyRes.body.id as string;

    const oneOffRes = await request(app)
      .post('/api/reminders')
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({ kind: 'ONE_OFF', localDate: '2026-11-28', localTime: '10:00', message: 'One-off 10am' });
    expect(oneOffRes.status).toBe(201);
    expect(oneOffRes.body.nextDueAt).toBe('2026-11-28T10:00:00.000Z');
    const oneOffId = oneOffRes.body.id as string;

    // 1. If rescheduling fails inside UserService's tx, both user_timezone and reminder rows roll back
    failReschedule = true;
    const failedChange = await request(app)
      .patch('/api/profile/timezone')
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({ timezone: 'Asia/Karachi' });
    expect(failedChange.status).toBe(500);

    const meAfterFail = await request(app).get('/api/me').set('Cookie', student.cookie);
    expect(meAfterFail.body.userTimezone).toBe('UTC');

    const listAfterFail = await request(app).get('/api/reminders').set('Cookie', student.cookie);
    const dailyAfterFail = (listAfterFail.body.reminders as Array<{ id: string; timezone: string; nextDueAt: string }>).find(
      (r) => r.id === dailyId,
    )!;
    expect(dailyAfterFail.timezone).toBe('UTC');
    expect(dailyAfterFail.nextDueAt).toBe('2026-11-27T10:00:00.000Z');

    // 2. When rescheduling succeeds (UTC -> Asia/Karachi UTC+5 at 08:00Z = 13:00 PKT):
    //    - DAILY 10:00 PKT today (05:00Z) has passed -> rescheduled to tomorrow 2026-11-28T05:00:00.000Z
    //    - ONE_OFF 2026-11-28 10:00 PKT -> rescheduled to 2026-11-28T05:00:00.000Z
    failReschedule = false;
    const okChange = await request(app)
      .patch('/api/profile/timezone')
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({ timezone: 'Asia/Karachi' });
    expect(okChange.status).toBe(200);
    expect(okChange.body.userTimezone).toBe('Asia/Karachi');

    const listAfterOk = await request(app).get('/api/reminders').set('Cookie', student.cookie);
    const reminders = listAfterOk.body.reminders as Array<{
      id: string;
      timezone: string;
      nextDueAt: string;
    }>;
    const dailyAfterOk = reminders.find((r) => r.id === dailyId)!;
    const oneOffAfterOk = reminders.find((r) => r.id === oneOffId)!;

    expect(dailyAfterOk.timezone).toBe('Asia/Karachi');
    expect(dailyAfterOk.nextDueAt).toBe('2026-11-28T05:00:00.000Z');
    expect(oneOffAfterOk.timezone).toBe('Asia/Karachi');
    expect(oneOffAfterOk.nextDueAt).toBe('2026-11-28T05:00:00.000Z');
  });

  it('uses the next valid time when a local time does not exist due to DST spring-forward (ADR-005)', async () => {
    // 2026-03-08 in America/New_York springs forward from 01:59:59 EST (UTC-5) to 03:00:00 EDT (UTC-4).
    // 02:30 does not exist -> next valid time is 03:00:00 EDT = 2026-03-08T07:00:00.000Z.
    const resolved = resolveLocalDateTimeToUtc('2026-03-08', '02:30', 'America/New_York');
    expect(resolved.toISOString()).toBe('2026-03-08T07:00:00.000Z');

    // Fall-back ambiguous time: 2026-11-01 01:30 occurs twice in America/New_York; first occurrence is EDT (UTC-4) = 05:30Z
    const fallBack = resolveLocalDateTimeToUtc('2026-11-01', '01:30', 'America/New_York');
    expect(fallBack.toISOString()).toBe('2026-11-01T05:30:00.000Z');

    // End-to-end via API for both ONE_OFF and DAILY across spring-forward
    const clock = new FixedClock('2026-03-08T05:00:00.000Z'); // 00:00 EST on 2026-03-08
    const { app } = await buildTestApp({ clock });
    const student = await createSignedInStudent(
      app,
      'dst@example.com',
      'DstStudent',
      'America/New_York',
    );

    const oneOff = await request(app)
      .post('/api/reminders')
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({
        kind: 'ONE_OFF',
        localDate: '2026-03-08',
        localTime: '02:30',
        message: 'Spring forward one-off',
      });
    expect(oneOff.status).toBe(201);
    expect(oneOff.body.nextDueAt).toBe('2026-03-08T07:00:00.000Z');

    const daily = await request(app)
      .post('/api/reminders')
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({
        kind: 'DAILY',
        localTime: '02:30',
        message: 'Spring forward daily',
      });
    expect(daily.status).toBe(201);
    expect(daily.body.nextDueAt).toBe('2026-03-08T07:00:00.000Z');
  });

  it('isolates schedules per Student (404 for another Student) and enforces auth, incomplete profile (409), and JSON-only (415)', async () => {
    const { app } = await buildTestApp();
    const alice = await createSignedInStudent(app, 'alice-rem@example.com', 'AliceRem', 'UTC');
    const bob = await createSignedInStudent(app, 'bob-rem@example.com', 'BobRem', 'UTC');

    const created = await request(app)
      .post('/api/reminders')
      .set('Cookie', alice.cookie)
      .set('Content-Type', 'application/json')
      .send({ kind: 'DAILY', localTime: '09:30', message: 'Alice private reminder' });
    expect(created.status).toBe(201);
    const aliceScheduleId = created.body.id as string;

    // Bob cannot see Alice's schedule
    const bobList = await request(app).get('/api/reminders').set('Cookie', bob.cookie);
    expect(bobList.status).toBe(200);
    expect(bobList.body).toEqual({ reminders: [] });

    // Bob cannot delete Alice's schedule (404) or invalid UUID (404)
    const bobDelete = await request(app)
      .delete(`/api/reminders/${aliceScheduleId}`)
      .set('Cookie', bob.cookie)
      .set('Content-Type', 'application/json')
      .send({});
    expect(bobDelete.status).toBe(404);
    expect(bobDelete.body.code).toBe('REMINDER_NOT_FOUND');

    const badUuidDelete = await request(app)
      .delete('/api/reminders/not-a-uuid')
      .set('Cookie', bob.cookie)
      .set('Content-Type', 'application/json')
      .send({});
    expect(badUuidDelete.status).toBe(404);
    expect(badUuidDelete.body.code).toBe('REMINDER_NOT_FOUND');

    // Unauthenticated blocked with 401
    expect((await request(app).get('/api/reminders')).status).toBe(401);
    expect(
      (
        await request(app)
          .post('/api/reminders')
          .set('Content-Type', 'application/json')
          .send({ kind: 'DAILY', localTime: '09:00', message: 'No auth' })
      ).status,
    ).toBe(401);

    // Incomplete profile returns 409 PROFILE_INCOMPLETE
    const incompleteSignUp = await request(app)
      .post('/api/auth/sign-up')
      .set('Content-Type', 'application/json')
      .send({ email: 'inc-rem@example.com', password: 'Password123!' });
    const incCookie = getAccessCookie(incompleteSignUp);
    const incRes = await request(app).get('/api/reminders').set('Cookie', incCookie);
    expect(incRes.status).toBe(409);
    expect(incRes.body.code).toBe('PROFILE_INCOMPLETE');

    // Non-JSON state-changing request returns 415
    const nonJson = await request(app)
      .post('/api/reminders')
      .set('Cookie', alice.cookie)
      .set('Content-Type', 'text/plain')
      .send('plain');
    expect(nonJson.status).toBe(415);
    expect(nonJson.body.code).toBe('UNSUPPORTED_MEDIA_TYPE');

    const nonJsonNotices = await request(app)
      .post('/api/reminders/notices')
      .set('Cookie', alice.cookie)
      .set('Content-Type', 'text/plain')
      .send('plain');
    expect(nonJsonNotices.status).toBe(415);
  });

  describe('EmailService adapters (Console & Brevo with mocked fetch, zero network calls)', () => {
    it('ConsoleEmailService masks recipient email and never prints raw email addresses', async () => {
      const lines: string[] = [];
      const adapter = new ConsoleEmailService((line) => lines.push(line));
      await adapter.send({
        to: 'secret.student@university.edu',
        subject: 'Study Platform Reminder',
        text: 'Study chapter 4',
        idempotencyKey: 'reminder:sched-1:2026-11-27T09:00:00.000Z',
      });

      expect(lines).toHaveLength(1);
      expect(lines[0]).not.toContain('secret.student@university.edu');
      expect(lines[0]).toContain('s***@university.edu');
      expect(lines[0]).toContain('reminder:sched-1:2026-11-27T09:00:00.000Z');
    });

    it('BrevoEmailService sends expected payload with AbortSignal timeout and classifies errors without leaking secrets or emails', async () => {
      const fakeSecretKey = 'xkeysib-super-secret-test-key-999';
      const recipientEmail = 'private.user@example.org';
      const mockFetch = vi.fn<typeof fetch>();

      const adapter = new BrevoEmailService({
        apiKey: fakeSecretKey,
        senderEmail: 'noreply@example.com',
        senderName: 'Study Platform',
        timeoutMs: 15_000,
        fetchImpl: mockFetch,
      });

      // 1. Success (201)
      mockFetch.mockResolvedValueOnce(
        new Response(JSON.stringify({ messageId: '<msg-1>' }), { status: 201 }),
      );
      await adapter.send({
        to: recipientEmail,
        subject: 'Study Platform Reminder',
        text: 'Review flashcards',
        idempotencyKey: 'reminder:s1:2026-11-27T09:00:00.000Z',
      });

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe(BREVO_SEND_ENDPOINT);
      expect(init?.method).toBe('POST');
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      expect((init?.headers as Record<string, string>)['api-key']).toBe(fakeSecretKey);
      const parsedBody = JSON.parse(String(init?.body)) as {
        sender: { email: string; name: string };
        to: Array<{ email: string }>;
        subject: string;
        textContent: string;
        headers: Record<string, string>;
      };
      expect(parsedBody).toEqual({
        sender: { email: 'noreply@example.com', name: 'Study Platform' },
        to: [{ email: recipientEmail }],
        subject: 'Study Platform Reminder',
        textContent: 'Review flashcards',
        headers: { 'X-Idempotency-Key': 'reminder:s1:2026-11-27T09:00:00.000Z' },
      });

      // 2. Permanent 4xx (e.g. 400 invalid_parameter)
      mockFetch.mockResolvedValueOnce(
        new Response(
          JSON.stringify({ code: 'invalid_parameter', message: `bad email ${recipientEmail}` }),
          { status: 400 },
        ),
      );
      let caught: unknown;
      try {
        await adapter.send({
          to: recipientEmail,
          subject: 'Study Platform Reminder',
          text: 'Test',
          idempotencyKey: 'k-perm',
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(EmailSendError);
      expect((caught as EmailSendError).permanent).toBe(true);
      expect((caught as EmailSendError).message).not.toContain(fakeSecretKey);
      expect((caught as EmailSendError).message).not.toContain(recipientEmail);

      // 3. Transient 429 & 503
      mockFetch.mockResolvedValueOnce(new Response('rate limited', { status: 429 }));
      try {
        await adapter.send({
          to: recipientEmail,
          subject: 'Study Platform Reminder',
          text: 'Test',
          idempotencyKey: 'k-429',
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(EmailSendError);
      expect((caught as EmailSendError).permanent).toBe(false);

      // 4. Timeout / AbortError treated as transient without leaking secrets
      const timeoutErr = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      mockFetch.mockRejectedValueOnce(timeoutErr);
      try {
        await adapter.send({
          to: recipientEmail,
          subject: 'Study Platform Reminder',
          text: 'Test',
          idempotencyKey: 'k-timeout',
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(EmailSendError);
      expect((caught as EmailSendError).permanent).toBe(false);
      expect((caught as EmailSendError).message).toMatch(/timed out/i);
      expect((caught as EmailSendError).message).not.toContain(fakeSecretKey);
      expect((caught as EmailSendError).message).not.toContain(recipientEmail);
    });
  });
});
