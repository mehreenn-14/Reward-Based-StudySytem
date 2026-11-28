import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import request from 'supertest';
import {
  computeConfirmationRemainingSeconds,
  computeDisplayedElapsedSeconds,
  formatDurationHms,
} from '../client/src/studyTimerDisplay.js';
import { InMemoryEconomyService } from '../src/economy/index.js';
import { createApp } from '../src/presentation/app.js';
import { ACCESS_TOKEN_COOKIE } from '../src/presentation/middleware/cookies.js';
import { createLocalJoseJwtVerifier } from '../src/presentation/middleware/jwt-verifier.js';
import { NoopReminderService } from '../src/reminder/index.js';
import { FixedClock } from '../src/shared/clock.js';
import {
  createStudyService,
  floorMinutesBetween,
  splitSegmentAtLocalMidnights,
} from '../src/study/index.js';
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

describe('S5 Study pure timer, midnight splitting, and display helpers (NFR-003, BR-005, BR-019, AC-022)', () => {
  it('splits 23:30 -> 00:20 across local midnight in a non-DST zone (Asia/Karachi)', () => {
    // 2026-11-26 23:30 PKT (UTC+5) = 2026-11-26T18:30:00Z
    const startedAt = new Date('2026-11-26T18:30:00.000Z');
    const endedAt = new Date('2026-11-26T19:20:00.000Z'); // 00:20 PKT

    const pieces = splitSegmentAtLocalMidnights(startedAt, endedAt, 'Asia/Karachi');
    expect(pieces.map((p) => ({ localDate: p.localDate, minutes: p.minutes }))).toEqual([
      { localDate: '2026-11-26', minutes: 30 },
      { localDate: '2026-11-27', minutes: 20 },
    ]);
  });

  it('splits across local midnights accurately in a DST zone (America/New_York spring-forward and fall-back)', () => {
    // Fall-back day (2026-11-01 in America/New_York has 25 hours):
    // 2026-10-31 23:30 EDT = 2026-11-01T03:30:00Z
    // 2026-11-02 00:15 EST = 2026-11-02T05:15:00Z
    const fallBackPieces = splitSegmentAtLocalMidnights(
      new Date('2026-11-01T03:30:00.000Z'),
      new Date('2026-11-02T05:15:00.000Z'),
      'America/New_York',
    );
    expect(fallBackPieces.map((p) => ({ localDate: p.localDate, minutes: p.minutes }))).toEqual([
      { localDate: '2026-10-31', minutes: 30 },
      { localDate: '2026-11-01', minutes: 1500 }, // 25 hours
      { localDate: '2026-11-02', minutes: 15 },
    ]);

    // Spring-forward day (2026-03-08 in America/New_York has 23 hours):
    // 2026-03-07 23:30 EST = 2026-03-08T04:30:00Z
    // 2026-03-09 00:15 EDT = 2026-03-09T04:15:00Z
    const springForwardPieces = splitSegmentAtLocalMidnights(
      new Date('2026-03-08T04:30:00.000Z'),
      new Date('2026-03-09T04:15:00.000Z'),
      'America/New_York',
    );
    expect(
      springForwardPieces.map((p) => ({ localDate: p.localDate, minutes: p.minutes })),
    ).toEqual([
      { localDate: '2026-03-07', minutes: 30 },
      { localDate: '2026-03-08', minutes: 1380 }, // 23 hours
      { localDate: '2026-03-09', minutes: 15 },
    ]);
  });

  it('floors sub-minute segment durations per piece (Gap C)', () => {
    const start = new Date('2026-11-27T10:00:00.000Z');
    expect(floorMinutesBetween(start, new Date('2026-11-27T10:00:59.000Z'))).toBe(0);
    expect(floorMinutesBetween(start, new Date('2026-11-27T10:01:59.000Z'))).toBe(1);
    expect(floorMinutesBetween(start, new Date('2026-11-27T10:02:00.000Z'))).toBe(2);
  });

  it('computes client displayed elapsed time and 5-minute confirmation countdown from server timestamps', () => {
    const syncedAtMs = 1_000_000;
    // Backgrounded tab for 75 seconds while ACTIVE adds 75s to countedSeconds
    expect(
      computeDisplayedElapsedSeconds({
        state: 'ACTIVE',
        countedSeconds: 120,
        syncedAtMs,
        clientNowMs: syncedAtMs + 75_000,
      }),
    ).toBe(195);

    // PAUSED keeps elapsed frozen
    expect(
      computeDisplayedElapsedSeconds({
        state: 'PAUSED',
        countedSeconds: 120,
        syncedAtMs,
        clientNowMs: syncedAtMs + 75_000,
      }),
    ).toBe(120);

    expect(formatDurationHms(3665)).toBe('01:01:05');

    expect(
      computeConfirmationRemainingSeconds({
        serverNowIso: '2026-11-27T13:01:00.000Z',
        deadlineAtIso: '2026-11-27T13:05:00.000Z',
        syncedAtMs,
        clientNowMs: syncedAtMs + 30_000,
      }),
    ).toBe(210);
  });
});

describe('S5 Study Timer API & Service Key Checks (FR-004, NFR-003, BR-019, AC-004, AC-014, AC-022)', () => {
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

  async function buildTestApp(clock = new FixedClock('2026-11-27T10:00:00.000Z')) {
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
    const studyService = createStudyService({ pool, clock, economyService });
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
      studyService,
      jwtVerifier,
    });

    return { app, clock, userService, studyService };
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

  async function advanceActiveWithHeartbeats(
    app: ReturnType<typeof createApp>,
    clock: FixedClock,
    cookie: string,
    totalMinutes: number,
  ): Promise<void> {
    let remaining = totalMinutes;
    while (remaining > 2) {
      clock.advanceMinutes(2);
      remaining -= 2;
      const hb = await request(app)
        .post('/api/study/sessions/current/heartbeat')
        .set('Cookie', cookie)
        .send({});
      expect(hb.status).toBe(200);
    }
    if (remaining > 0) {
      clock.advanceMinutes(remaining);
    }
  }

  it('requires auth, completed profile, and JSON content type on /api/study/*', async () => {
    const { app } = await buildTestApp();

    const unauth = await request(app).get('/api/study/sessions/current');
    expect(unauth.status).toBe(401);
    expect(unauth.body.code).toBe('UNAUTHORIZED');

    const signUp = await request(app)
      .post('/api/auth/sign-up')
      .send({ email: 'incomplete@example.com', password: 'password123' });
    const cookie = getAccessCookie(signUp);

    const incompleteGet = await request(app)
      .get('/api/study/sessions/current')
      .set('Cookie', cookie);
    expect(incompleteGet.status).toBe(409);
    expect(incompleteGet.body.code).toBe('PROFILE_INCOMPLETE');

    const nonJson = await request(app)
      .post('/api/study/sessions')
      .set('Cookie', cookie)
      .set('Content-Type', 'text/plain')
      .send('start');
    expect(nonJson.status).toBe(415);
    expect(nonJson.body.code).toBe('UNSUPPORTED_MEDIA_TYPE');
  });

  it('rejects a second start while ACTIVE or PAUSED, and allows only one of two simultaneous starts (BR-019, AC-022)', async () => {
    const { app } = await buildTestApp();
    const { cookie } = await createSignedInStudent(app, 'one@example.com', 'SoloStudy', 'UTC');

    // Simultaneous starts -> exactly one 201 and one 409 SESSION_ALREADY_OPEN
    const [r1, r2] = await Promise.all([
      request(app).post('/api/study/sessions').set('Cookie', cookie).send({}),
      request(app).post('/api/study/sessions').set('Cookie', cookie).send({}),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([201, 409]);
    const rejected = r1.status === 409 ? r1 : r2;
    expect(rejected.body.code).toBe('SESSION_ALREADY_OPEN');

    // Second start while PAUSED is also rejected
    const paused = await request(app)
      .post('/api/study/sessions/current/pause')
      .set('Cookie', cookie)
      .send({});
    expect(paused.status).toBe(200);
    expect(paused.body.session.state).toBe('PAUSED');

    const startWhilePaused = await request(app)
      .post('/api/study/sessions')
      .set('Cookie', cookie)
      .send({});
    expect(startWhilePaused.status).toBe(409);
    expect(startWhilePaused.body.code).toBe('SESSION_ALREADY_OPEN');
  });

  it('start -> pause -> resume -> stop excludes paused time, and stop while PAUSED adds no extra minutes (FR-004, AC-004)', async () => {
    const clock = new FixedClock('2026-11-27T10:00:00.000Z');
    const { app } = await buildTestApp(clock);
    const { cookie, userId } = await createSignedInStudent(app, 'flow@example.com', 'FlowStu', 'UTC');

    const started = await request(app).post('/api/study/sessions').set('Cookie', cookie).send({});
    expect(started.status).toBe(201);
    expect(started.body.session.state).toBe('ACTIVE');
    const sessionId = started.body.session.id as string;

    // Study 25 minutes (with heartbeats), then pause
    await advanceActiveWithHeartbeats(app, clock, cookie, 25);
    const paused = await request(app)
      .post('/api/study/sessions/current/pause')
      .set('Cookie', cookie)
      .send({});
    expect(paused.status).toBe(200);
    expect(paused.body.session.state).toBe('PAUSED');
    expect(paused.body.session.countedSeconds).toBe(25 * 60);
    expect(paused.body.todayMinutes).toBe(25);

    // Stay paused for 40 minutes (excluded); refresh cookie because total elapsed exceeds 60m JWT TTL
    clock.advanceMinutes(40);
    const refreshedFlowCookie = await signInFreshCookie(app, 'flow@example.com');
    const currentPaused = await request(app)
      .get('/api/study/sessions/current')
      .set('Cookie', refreshedFlowCookie);
    expect(currentPaused.status).toBe(200);
    expect(currentPaused.body.session.countedSeconds).toBe(25 * 60);

    // Resume and study 15 minutes (with heartbeats), then pause again
    const resumed = await request(app)
      .post('/api/study/sessions/current/resume')
      .set('Cookie', refreshedFlowCookie)
      .send({});
    expect(resumed.status).toBe(200);
    expect(resumed.body.session.state).toBe('ACTIVE');

    await advanceActiveWithHeartbeats(app, clock, refreshedFlowCookie, 15);
    const pausedAgain = await request(app)
      .post('/api/study/sessions/current/pause')
      .set('Cookie', refreshedFlowCookie)
      .send({});
    expect(pausedAgain.status).toBe(200);
    expect(pausedAgain.body.todayMinutes).toBe(40);

    // Wait 10 minutes while PAUSED and stop -> adds 0 extra minutes
    clock.advanceMinutes(10);
    const stopped = await request(app)
      .post('/api/study/sessions/current/stop')
      .set('Cookie', refreshedFlowCookie)
      .send({});
    expect(stopped.status).toBe(200);
    expect(stopped.body.session.state).toBe('STOPPED');
    expect(stopped.body.session.countedSeconds).toBe(40 * 60);
    expect(stopped.body.todayMinutes).toBe(40);

    const segs = await pool.query<{ minutes: number }>(
      `SELECT minutes FROM study_segments WHERE session_id = $1 ORDER BY started_at ASC`,
      [sessionId],
    );
    expect(segs.rows.map((r) => r.minutes)).toEqual([25, 15]);

    const curAfterStop = await request(app)
      .get('/api/study/sessions/current')
      .set('Cookie', refreshedFlowCookie);
    expect(curAfterStop.status).toBe(200);
    expect(curAfterStop.body.session).toBeNull();
    expect(curAfterStop.body.todayMinutes).toBe(40);
    expect(userId).toBeTruthy();
  });

  it('shows confirmation at 180:00 (not 179:59), accepts at 4:59 and schedules next at +180m, rejects at 5:00 (NFR-003, AC-014)', async () => {
    const clock = new FixedClock('2026-11-27T08:00:00.000Z');
    const { app } = await buildTestApp(clock);
    const { cookie } = await createSignedInStudent(app, 'confirm@example.com', 'ConfirmStu', 'UTC');

    await request(app).post('/api/study/sessions').set('Cookie', cookie).send({});

    // Keep heartbeats alive every 2 minutes up to 179m59s
    let activeCookie = cookie;
    for (let i = 0; i < 89; i += 1) {
      clock.advanceMinutes(2);
      if (i % 25 === 24) {
        activeCookie = await signInFreshCookie(app, 'confirm@example.com');
      }
      const hb = await request(app)
        .post('/api/study/sessions/current/heartbeat')
        .set('Cookie', activeCookie)
        .send({});
      expect(hb.status).toBe(200);
    }

    // 178m -> advance 1m59s to 179m59s
    clock.advanceMs(119_000);
    let freshCookie = await signInFreshCookie(app, 'confirm@example.com');

    const before180 = await request(app)
      .get('/api/study/sessions/current')
      .set('Cookie', freshCookie);
    expect(before180.status).toBe(200);
    expect(before180.body.session.confirmation).toBeNull();

    const earlyConfirm = await request(app)
      .post('/api/study/sessions/current/confirm')
      .set('Cookie', freshCookie)
      .send({});
    expect(earlyConfirm.status).toBe(409);
    expect(earlyConfirm.body.code).toBe('CONFIRMATION_NOT_DUE');

    // Advance 1s -> 180:00 -> prompt shown (heartbeat keeps session alive before 11:03Z)
    clock.advanceMs(1_000);
    await request(app)
      .post('/api/study/sessions/current/heartbeat')
      .set('Cookie', freshCookie)
      .send({});
    const at180 = await request(app)
      .get('/api/study/sessions/current')
      .set('Cookie', freshCookie);
    expect(at180.status).toBe(200);
    expect(at180.body.session.confirmation).toEqual({
      dueAt: '2026-11-27T11:00:00.000Z',
      deadlineAt: '2026-11-27T11:05:00.000Z',
    });

    // Advance to 4:59 into window (11:04:59Z); keep heartbeats alive every 2m (< 3m threshold)
    clock.set('2026-11-27T11:02:00.000Z');
    await request(app)
      .post('/api/study/sessions/current/heartbeat')
      .set('Cookie', freshCookie)
      .send({});
    clock.set('2026-11-27T11:04:00.000Z');
    await request(app)
      .post('/api/study/sessions/current/heartbeat')
      .set('Cookie', freshCookie)
      .send({});
    clock.set('2026-11-27T11:04:59.000Z');

    const confirmedAt459 = await request(app)
      .post('/api/study/sessions/current/confirm')
      .set('Cookie', freshCookie)
      .send({});
    expect(confirmedAt459.status).toBe(200);
    expect(confirmedAt459.body.session.state).toBe('ACTIVE');
    expect(confirmedAt459.body.session.confirmedUntil).toBe('2026-11-27T11:00:00.000Z');
    expect(confirmedAt459.body.session.confirmation).toBeNull();

    // Next prompt is due 180 minutes after previous prompt (11:00 + 3h = 14:00Z)
    // Step from 11:06:00Z to 14:00:00Z via 2m heartbeats
    let nextTickMs = Date.parse('2026-11-27T11:06:00.000Z');
    const targetDueMs = Date.parse('2026-11-27T14:00:00.000Z');
    let hbCount = 0;
    while (nextTickMs <= targetDueMs) {
      clock.set(new Date(nextTickMs));
      if (hbCount % 25 === 0) {
        freshCookie = await signInFreshCookie(app, 'confirm@example.com');
      }
      const res = await request(app)
        .post('/api/study/sessions/current/heartbeat')
        .set('Cookie', freshCookie)
        .send({});
      expect(res.status).toBe(200);
      hbCount += 1;
      nextTickMs += 2 * 60_000;
    }

    clock.set('2026-11-27T14:00:00.000Z');
    freshCookie = await signInFreshCookie(app, 'confirm@example.com');
    const secondPrompt = await request(app)
      .get('/api/study/sessions/current')
      .set('Cookie', freshCookie);
    expect(secondPrompt.body.session.confirmation).toEqual({
      dueAt: '2026-11-27T14:00:00.000Z',
      deadlineAt: '2026-11-27T14:05:00.000Z',
    });

    // Keep heartbeats alive at 14:02Z and 14:04Z, then try confirming at exactly 5:00 (14:05:00Z) -> rejected and stopped
    clock.set('2026-11-27T14:02:00.000Z');
    await request(app)
      .post('/api/study/sessions/current/heartbeat')
      .set('Cookie', freshCookie)
      .send({});
    clock.set('2026-11-27T14:04:00.000Z');
    await request(app)
      .post('/api/study/sessions/current/heartbeat')
      .set('Cookie', freshCookie)
      .send({});

    clock.set('2026-11-27T14:05:00.000Z');
    const tooLate = await request(app)
      .post('/api/study/sessions/current/confirm')
      .set('Cookie', freshCookie)
      .send({});
    expect(tooLate.status).toBe(409);
    expect(tooLate.body.code).toBe('CONFIRMATION_TOO_LATE');

    // Session is now STOPPED and counted 360 minutes (ends at 14:00:00Z, not 14:05:00Z)
    const afterTooLate = await request(app)
      .get('/api/study/sessions/current')
      .set('Cookie', freshCookie);
    expect(afterTooLate.body.session).toBeNull();
    expect(afterTooLate.body.todayMinutes).toBe(360);
  });

  it('finalizeTimedOut() stops multiple unconfirmed sessions at the 180-minute mark and is idempotent (NFR-003, AC-014)', async () => {
    const clock = new FixedClock('2026-11-27T08:00:00.000Z');
    const { app, studyService } = await buildTestApp(clock);
    const stuA = await createSignedInStudent(app, 'ta@example.com', 'TimerA', 'UTC');
    const stuB = await createSignedInStudent(app, 'tb@example.com', 'TimerB', 'Asia/Karachi');

    await request(app).post('/api/study/sessions').set('Cookie', stuA.cookie).send({});
    await request(app).post('/api/study/sessions').set('Cookie', stuB.cookie).send({});

    // Simulate active heartbeats for both up to 184m (so neither is interrupted, only timed out at 185m)
    let cA = stuA.cookie;
    let cB = stuB.cookie;
    for (let m = 2; m <= 184; m += 2) {
      clock.set(new Date(Date.parse('2026-11-27T08:00:00.000Z') + m * 60_000));
      if (m % 50 === 0) {
        cA = await signInFreshCookie(app, 'ta@example.com');
        cB = await signInFreshCookie(app, 'tb@example.com');
      }
      await request(app).post('/api/study/sessions/current/heartbeat').set('Cookie', cA).send({});
      await request(app).post('/api/study/sessions/current/heartbeat').set('Cookie', cB).send({});
    }

    // Advance to 185m (11:05:00Z)
    clock.set('2026-11-27T11:05:00.000Z');
    const firstRun = await studyService.finalizeTimedOut();
    expect(firstRun.finalizedCount).toBe(2);

    // Idempotent second call changes nothing
    const secondRun = await studyService.finalizeTimedOut();
    expect(secondRun.finalizedCount).toBe(0);

    // Both segments ended at 11:00:00Z (180 minutes, NOT 185)
    const segs = await pool.query<{ user_id: string; minutes: number; ended_at: Date }>(
      `SELECT user_id, minutes, ended_at FROM study_segments ORDER BY user_id`,
    );
    expect(segs.rows).toHaveLength(2);
    for (const row of segs.rows) {
      expect(row.minutes).toBe(180);
      expect(row.ended_at.toISOString()).toBe('2026-11-27T11:00:00.000Z');
    }
  });

  it('handles interruption boundaries (2:59 vs 3:00), finalisation on GET/start, and earlier-end precedence with timeout (BR-019, ADR-003, AC-022)', async () => {
    const clock = new FixedClock('2026-11-27T09:00:00.000Z');
    const { app } = await buildTestApp(clock);
    const { cookie } = await createSignedInStudent(app, 'int@example.com', 'InterruptStu', 'UTC');

    // Case 1: 2:59 without heartbeat is NOT interrupted; 3:00 IS interrupted
    await request(app).post('/api/study/sessions').set('Cookie', cookie).send({});
    await advanceActiveWithHeartbeats(app, clock, cookie, 10); // 09:10
    await request(app).post('/api/study/sessions/current/heartbeat').set('Cookie', cookie).send({});

    clock.advanceMs(2 * 60_000 + 59_000); // 09:12:59 -> 2:59 since last heartbeat
    const stillActive = await request(app)
      .get('/api/study/sessions/current')
      .set('Cookie', cookie);
    expect(stillActive.status).toBe(200);
    expect(stillActive.body.session.state).toBe('ACTIVE');

    clock.advanceMs(1_000); // 09:13:00 -> 3:00 since last heartbeat (09:10)
    const interruptedOnGet = await request(app)
      .get('/api/study/sessions/current')
      .set('Cookie', cookie);
    expect(interruptedOnGet.status).toBe(200);
    expect(interruptedOnGet.body.session).toBeNull();
    expect(interruptedOnGet.body.todayMinutes).toBe(10);
    expect(interruptedOnGet.body.interruptedNotice).toMatchObject({
      endedAt: '2026-11-27T09:10:00.000Z',
      countedMinutes: 10,
      countedSeconds: 600,
    });

    // Notice is only emitted when just closed
    const nextGet = await request(app).get('/api/study/sessions/current').set('Cookie', cookie);
    expect(nextGet.body.interruptedNotice).toBeNull();

    // Case 2: Starting a new session finalises an interrupted session first (refresh cookie at 10:00Z = +60m)
    clock.set('2026-11-27T10:00:00.000Z');
    const cookie10 = await signInFreshCookie(app, 'int@example.com');
    await request(app).post('/api/study/sessions').set('Cookie', cookie10).send({});
    await advanceActiveWithHeartbeats(app, clock, cookie10, 5); // 10:05 heartbeat
    await request(app).post('/api/study/sessions/current/heartbeat').set('Cookie', cookie10).send({});
    clock.advanceMinutes(10); // 10:15 -> interrupted (10m since last hb)
    const restart = await request(app).post('/api/study/sessions').set('Cookie', cookie10).send({});
    expect(restart.status).toBe(201);
    expect(restart.body.session.state).toBe('ACTIVE');
    expect(restart.body.todayMinutes).toBe(15); // 10 + 5

    await request(app).post('/api/study/sessions/current/stop').set('Cookie', cookie10).send({});

    // Case 3: Both timeout and interruption apply when lastHeartbeatAt (20m) < dueAt (180m) -> earlier end (20m), INTERRUPTED
    clock.set('2026-11-27T11:00:00.000Z');
    const cookie11 = await signInFreshCookie(app, 'int@example.com');
    const s3 = await request(app).post('/api/study/sessions').set('Cookie', cookie11).send({});
    const s3Id = s3.body.session.id as string;
    await advanceActiveWithHeartbeats(app, clock, cookie11, 20); // 11:20
    await request(app).post('/api/study/sessions/current/heartbeat').set('Cookie', cookie11).send({});
    clock.set('2026-11-27T15:00:00.000Z'); // 240m later (both timeout at 14:00 and interrupt at 11:20 apply)
    const freshCookie = await signInFreshCookie(app, 'int@example.com');
    const getBoth = await request(app)
      .get('/api/study/sessions/current')
      .set('Cookie', freshCookie);
    expect(getBoth.body.session).toBeNull();
    expect(getBoth.body.interruptedNotice.endedAt).toBe('2026-11-27T11:20:00.000Z');
    const s3Row = await pool.query<{ state: string; stopped_at: Date | null }>(
      `SELECT state, stopped_at FROM study_sessions WHERE id = $1`,
      [s3Id],
    );
    expect(s3Row.rows[0]?.state).toBe('INTERRUPTED');
    expect(s3Row.rows[0]?.stopped_at).toBeNull();
  });

  it('splits segments across local midnight (and two midnights) and keeps recorded local_date after a timezone change (AC-022, ADR-003)', async () => {
    // 2026-11-26 23:30 Asia/Karachi (UTC+5) = 2026-11-26T18:30:00Z
    const clock = new FixedClock('2026-11-26T18:30:00.000Z');
    const { app } = await buildTestApp(clock);
    const { cookie, userId } = await createSignedInStudent(
      app,
      'mid@example.com',
      'MidnightStu',
      'Asia/Karachi',
    );

    const started = await request(app).post('/api/study/sessions').set('Cookie', cookie).send({});
    const s1Id = started.body.session.id as string;

    // 2026-11-27 00:20 PKT = 19:20Z (50m total across midnight, keeping heartbeats alive)
    await advanceActiveWithHeartbeats(app, clock, cookie, 50);
    const stopped = await request(app)
      .post('/api/study/sessions/current/stop')
      .set('Cookie', cookie)
      .send({});
    expect(stopped.status).toBe(200);
    expect(stopped.body.localDate).toBe('2026-11-27');
    expect(stopped.body.todayMinutes).toBe(20);

    const segs1 = await pool.query<{ local_date: string; minutes: number }>(
      `SELECT to_char(local_date, 'YYYY-MM-DD') AS local_date, minutes
       FROM study_segments WHERE session_id = $1 ORDER BY started_at ASC`,
      [s1Id],
    );
    expect(segs1.rows).toEqual([
      { local_date: '2026-11-26', minutes: 30 },
      { local_date: '2026-11-27', minutes: 20 },
    ]);

    // Timezone change to America/New_York does NOT alter stored local_date rows
    const tzChange = await request(app)
      .patch('/api/profile/timezone')
      .set('Cookie', cookie)
      .send({ timezone: 'America/New_York' });
    expect(tzChange.status).toBe(200);

    const segsAfterTz = await pool.query<{ local_date: string; minutes: number }>(
      `SELECT to_char(local_date, 'YYYY-MM-DD') AS local_date, minutes
       FROM study_segments WHERE user_id = $1 ORDER BY started_at ASC`,
      [userId],
    );
    expect(segsAfterTz.rows).toEqual([
      { local_date: '2026-11-26', minutes: 30 },
      { local_date: '2026-11-27', minutes: 20 },
    ]);
  });

  it('rejects resume on a later local Day, closes the PAUSED session with no extra minutes, and allows a new start (BR-019)', async () => {
    // 2026-11-26 23:40 Asia/Karachi = 18:40Z
    const clock = new FixedClock('2026-11-26T18:40:00.000Z');
    const { app } = await buildTestApp(clock);
    const { cookie } = await createSignedInStudent(
      app,
      'dayend@example.com',
      'DayEndStu',
      'Asia/Karachi',
    );

    const started = await request(app).post('/api/study/sessions').set('Cookie', cookie).send({});
    const sessionId = started.body.session.id as string;

    // Pause at 23:55 PKT (15m, keeping heartbeats alive)
    await advanceActiveWithHeartbeats(app, clock, cookie, 15);
    await request(app).post('/api/study/sessions/current/pause').set('Cookie', cookie).send({});

    // Advance past local midnight to 00:05 PKT on Nov 27 (19:05Z)
    clock.set('2026-11-26T19:05:00.000Z');

    const resumeRes = await request(app)
      .post('/api/study/sessions/current/resume')
      .set('Cookie', cookie)
      .send({});
    expect(resumeRes.status).toBe(409);
    expect(resumeRes.body.code).toBe('SESSION_DAY_ENDED');

    // Session was committed as STOPPED with no extra minutes
    const row = await pool.query<{ state: string }>(
      `SELECT state FROM study_sessions WHERE id = $1`,
      [sessionId],
    );
    expect(row.rows[0]?.state).toBe('STOPPED');

    const segs = await pool.query<{ minutes: number }>(
      `SELECT minutes FROM study_segments WHERE session_id = $1`,
      [sessionId],
    );
    expect(segs.rows.map((r) => r.minutes)).toEqual([15]);

    // Starting a new session now succeeds
    const newStart = await request(app).post('/api/study/sessions').set('Cookie', cookie).send({});
    expect(newStart.status).toBe(201);
    expect(newStart.body.session.state).toBe('ACTIVE');
  });

  it('allows heartbeat only while ACTIVE and counts from timestamps across long gaps inside 3m (BR-019)', async () => {
    const clock = new FixedClock('2026-11-27T10:00:00.000Z');
    const { app } = await buildTestApp(clock);
    const { cookie } = await createSignedInStudent(app, 'hb@example.com', 'HbStu', 'UTC');

    // Heartbeat when idle -> 404 SESSION_NOT_FOUND
    const idleHb = await request(app)
      .post('/api/study/sessions/current/heartbeat')
      .set('Cookie', cookie)
      .send({});
    expect(idleHb.status).toBe(404);
    expect(idleHb.body.code).toBe('SESSION_NOT_FOUND');

    await request(app).post('/api/study/sessions').set('Cookie', cookie).send({});

    // Long gap of 2m50s inside the 3m threshold loses nothing
    clock.advanceMs(170_000);
    const hbRes = await request(app)
      .post('/api/study/sessions/current/heartbeat')
      .set('Cookie', cookie)
      .send({});
    expect(hbRes.status).toBe(200);
    expect(hbRes.body.session.countedSeconds).toBe(170);

    // Pause -> heartbeat rejected with 409 SESSION_STATE_INVALID
    await request(app).post('/api/study/sessions/current/pause').set('Cookie', cookie).send({});
    const pausedHb = await request(app)
      .post('/api/study/sessions/current/heartbeat')
      .set('Cookie', cookie)
      .send({});
    expect(pausedHb.status).toBe(409);
    expect(pausedHb.body.code).toBe('SESSION_STATE_INVALID');
  });

  it('enforces ownership across Students and ignores user_id in request body (ADR-001)', async () => {
    const { app } = await buildTestApp();
    const stuA = await createSignedInStudent(app, 'a@example.com', 'StudyA', 'UTC');
    const stuB = await createSignedInStudent(app, 'b@example.com', 'StudyB', 'UTC');

    await request(app).post('/api/study/sessions').set('Cookie', stuA.cookie).send({});

    // Student B sees no open session and cannot mutate Student A's session
    const getB = await request(app).get('/api/study/sessions/current').set('Cookie', stuB.cookie);
    expect(getB.status).toBe(200);
    expect(getB.body.session).toBeNull();

    // Even when Student B passes Student A's user_id in the body, it is ignored
    const pauseB = await request(app)
      .post('/api/study/sessions/current/pause')
      .set('Cookie', stuB.cookie)
      .send({ user_id: stuA.userId, userId: stuA.userId });
    expect(pauseB.status).toBe(404);
    expect(pauseB.body.code).toBe('SESSION_NOT_FOUND');

    const startB = await request(app)
      .post('/api/study/sessions')
      .set('Cookie', stuB.cookie)
      .send({ user_id: stuA.userId, userId: stuA.userId });
    expect(startB.status).toBe(201);

    // Verify Student A's session is still ACTIVE and Student B owns their own session
    const getA = await request(app).get('/api/study/sessions/current').set('Cookie', stuA.cookie);
    expect(getA.body.session.state).toBe('ACTIVE');

    const rows = await pool.query<{ user_id: string }>(
      `SELECT user_id FROM study_sessions WHERE state = 'ACTIVE'`,
    );
    expect(rows.rows.map((r) => r.user_id).sort()).toEqual([stuA.userId, stuB.userId].sort());
  });
});
