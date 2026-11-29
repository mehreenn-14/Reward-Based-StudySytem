import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import request from 'supertest';
import {
  InMemoryEconomyService,
  type AwardInput,
  type EconomyService,
} from '../src/economy/index.js';
import { createApp } from '../src/presentation/app.js';
import { ACCESS_TOKEN_COOKIE } from '../src/presentation/middleware/cookies.js';
import { createLocalJoseJwtVerifier } from '../src/presentation/middleware/jwt-verifier.js';
import { NoopReminderService } from '../src/reminder/index.js';
import { FixedClock } from '../src/shared/clock.js';
import { DOMAIN_CONFIG } from '../src/shared/config.js';
import { ValidationError } from '../src/shared/errors.js';
import type { Tx } from '../src/shared/types.js';
import {
  calculateCurrentStreak,
  createStudyService,
  previousDay,
  type MinimumHistoryEntry,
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

// ── B. Pure unit tests (no database, no clock) ──────────────────────────────

describe('S7 Streak pure calculation (FR-005, BR-021, AC-005)', () => {
  it('1. returns 0 and endsOn null when no minimum is in history', () => {
    const totals = new Map([
      ['2026-11-28', 120],
      ['2026-11-27', 90],
    ]);
    expect(calculateCurrentStreak(totals, [], '2026-11-28')).toEqual({
      currentStreak: 0,
      endsOn: null,
    });
  });

  it('2. keeps yesterday run when today has not yet met the minimum', () => {
    const totals = new Map([
      ['2026-11-26', 40],
      ['2026-11-27', 35],
      ['2026-11-28', 10],
    ]);
    const history: MinimumHistoryEntry[] = [{ effectiveFrom: '2026-11-20', minutes: 30 }];
    expect(calculateCurrentStreak(totals, history, '2026-11-28')).toEqual({
      currentStreak: 2,
      endsOn: 'yesterday',
    });
  });

  it('3. counts today when today is exactly the minimum, and not when 1 minute short', () => {
    const history: MinimumHistoryEntry[] = [{ effectiveFrom: '2026-11-20', minutes: 30 }];

    const metTotals = new Map([
      ['2026-11-26', 40],
      ['2026-11-27', 35],
      ['2026-11-28', 30],
    ]);
    expect(calculateCurrentStreak(metTotals, history, '2026-11-28')).toEqual({
      currentStreak: 3,
      endsOn: 'today',
    });

    const shortTotals = new Map([
      ['2026-11-26', 40],
      ['2026-11-27', 35],
      ['2026-11-28', 29],
    ]);
    expect(calculateCurrentStreak(shortTotals, history, '2026-11-28')).toEqual({
      currentStreak: 2,
      endsOn: 'yesterday',
    });
  });

  it('4. breaks the run on a missing or unmet day', () => {
    const totals = new Map([
      ['2026-11-25', 45], // D-3 met
      // 2026-11-26 (D-2) missing
      ['2026-11-27', 30], // D-1 met
      ['2026-11-28', 30], // today met
    ]);
    const history: MinimumHistoryEntry[] = [{ effectiveFrom: '2026-11-20', minutes: 30 }];
    expect(calculateCurrentStreak(totals, history, '2026-11-28')).toEqual({
      currentStreak: 2,
      endsOn: 'today',
    });
  });

  it('5. returns 0 and endsOn null when both yesterday and today are not met', () => {
    const totals = new Map([
      ['2026-11-26', 60],
      ['2026-11-27', 20],
      ['2026-11-28', 15],
    ]);
    const history: MinimumHistoryEntry[] = [{ effectiveFrom: '2026-11-20', minutes: 30 }];
    expect(calculateCurrentStreak(totals, history, '2026-11-28')).toEqual({
      currentStreak: 0,
      endsOn: null,
    });
  });

  it('6. changing the minimum today does not alter earlier Days (BR-021, AC-005)', () => {
    const history: MinimumHistoryEntry[] = [
      { effectiveFrom: '2026-11-23', minutes: 30 },
      { effectiveFrom: '2026-11-28', minutes: 60 },
    ];

    const todayMetTotals = new Map([
      ['2026-11-25', 40],
      ['2026-11-26', 40],
      ['2026-11-27', 40],
      ['2026-11-28', 61],
    ]);
    expect(calculateCurrentStreak(todayMetTotals, history, '2026-11-28')).toEqual({
      currentStreak: 4,
      endsOn: 'today',
    });

    const todayUnmetTotals = new Map([
      ['2026-11-25', 40],
      ['2026-11-26', 40],
      ['2026-11-27', 40],
      ['2026-11-28', 40],
    ]);
    expect(calculateCurrentStreak(todayUnmetTotals, history, '2026-11-28')).toEqual({
      currentStreak: 3,
      endsOn: 'yesterday',
    });
  });

  it('7. a later change does not re-judge earlier Days even if passed unsorted', () => {
    const history: MinimumHistoryEntry[] = [
      { effectiveFrom: '2026-11-26', minutes: 60 }, // intentionally unsorted
      { effectiveFrom: '2026-11-24', minutes: 30 },
    ];
    const totals = new Map([
      ['2026-11-24', 40], // judged at 30 -> met
      ['2026-11-25', 40], // judged at 30 -> met
      ['2026-11-26', 70], // judged at 60 -> met
      ['2026-11-27', 70], // judged at 60 -> met
    ]);
    expect(calculateCurrentStreak(totals, history, '2026-11-28')).toEqual({
      currentStreak: 4,
      endsOn: 'yesterday',
    });
  });

  it('8. Days before the first effectiveFrom never count even with high study minutes', () => {
    const history: MinimumHistoryEntry[] = [{ effectiveFrom: '2026-11-28', minutes: 30 }];
    const totals = new Map([
      ['2026-11-27', 100],
      ['2026-11-28', 30],
    ]);
    expect(calculateCurrentStreak(totals, history, '2026-11-28')).toEqual({
      currentStreak: 1,
      endsOn: 'today',
    });
  });

  it('9. previousDay handles month, year, and leap-day boundaries without timezone drift', () => {
    expect(previousDay('2026-03-01')).toBe('2026-02-28');
    expect(previousDay('2026-01-01')).toBe('2025-12-31');
    expect(previousDay('2024-03-01')).toBe('2024-02-29'); // 2024 is a leap year
    expect(previousDay('2024-02-29')).toBe('2024-02-28');
  });

  it('10. counts a 400-day run quickly and accurately', () => {
    const totals = new Map<string, number>();
    let day = '2026-11-28';
    for (let i = 0; i < 400; i += 1) {
      totals.set(day, 30);
      day = previousDay(day);
    }
    const firstEffective = day; // one day before the 400th day, or set to earliest day
    const earliestStudied = '2025-10-25'; // earlier than 400 days back from 2026-11-28
    const history: MinimumHistoryEntry[] = [
      { effectiveFrom: earliestStudied < firstEffective ? earliestStudied : firstEffective, minutes: 30 },
    ];

    const startMs = Date.now();
    const res = calculateCurrentStreak(totals, history, '2026-11-28');
    const elapsedMs = Date.now() - startMs;

    expect(res).toEqual({ currentStreak: 400, endsOn: 'today' });
    expect(elapsedMs).toBeLessThan(100);
  });
});

// ── A & C. Service and API tests against real test PostgreSQL ───────────────

describe('S7 Streaks API, Validation & Database Integration (FR-005, BR-005, BR-021, AC-005)', () => {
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

  async function buildTestApp(clock = new FixedClock('2026-11-28T10:00:00.000Z')) {
    const authGateway = await FakeAuthGateway.create({ clock });
    const innerEconomy = new InMemoryEconomyService(clock);
    const economyCalls: Array<{ method: string; input?: unknown }> = [];

    const spyEconomy: EconomyService = {
      async createWallet(tx: Tx, userId: string) {
        economyCalls.push({ method: 'createWallet', input: userId });
        return innerEconomy.createWallet(tx, userId);
      },
      async award(tx: Tx, input: AwardInput) {
        economyCalls.push({ method: 'award', input });
        return innerEconomy.award(tx, input);
      },
      spendCoins: innerEconomy.spendCoins.bind(innerEconomy),
      isProcessed: innerEconomy.isProcessed.bind(innerEconomy),
      escrow: innerEconomy.escrow.bind(innerEconomy),
      settleEscrow: innerEconomy.settleEscrow.bind(innerEconomy),
      earnedPoints: innerEconomy.earnedPoints.bind(innerEconomy),
      resetDue: innerEconomy.resetDue.bind(innerEconomy),
      getBalances: innerEconomy.getBalances.bind(innerEconomy),
      getLeaderboard: innerEconomy.getLeaderboard.bind(innerEconomy),
    };

    const reminderService = new NoopReminderService();
    const userService = createUserService({
      pool,
      economyService: innerEconomy,
      reminderService,
      authGateway,
      clock,
      appBaseUrl: 'http://localhost:5173',
    });
    const studyService = createStudyService({ pool, clock, economyService: spyEconomy });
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

    return { app, clock, userService, studyService, economyCalls, innerEconomy };
  }

  async function createSignedInStudent(
    app: ReturnType<typeof createApp>,
    email: string,
    displayName: string,
    timezone: string,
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

  async function insertClosedSegment(
    userId: string,
    localDate: string,
    minutes: number | null,
    sessionId?: string,
  ): Promise<string> {
    let sid = sessionId;
    if (!sid) {
      const sRes = await pool.query<{ id: string }>(
        `INSERT INTO study_sessions (user_id, state, timezone, started_at, last_heartbeat_at, stopped_at)
         VALUES ($1, $2, 'UTC', now(), now(), $3)
         RETURNING id`,
        [userId, minutes === null ? 'ACTIVE' : 'STOPPED', minutes === null ? null : new Date()],
      );
      sid = sRes.rows[0]!.id;
    }
    await pool.query(
      `INSERT INTO study_segments (session_id, user_id, local_date, started_at, ended_at, minutes)
       VALUES ($1, $2, $3::date, now(), $4, $5)`,
      [sid, userId, localDate, minutes === null ? null : new Date(), minutes],
    );
    return sid;
  }

  // ── A. Minimum validation (AC-005, BVA) ───────────────────────────────────

  it('A. validates minimumMinutes with BVA (0, 1, 1440, 1441) and rejects invalid types/bodies', async () => {
    const { app, studyService } = await buildTestApp();
    const { cookie, userId } = await createSignedInStudent(app, 'bva@example.com', 'BvaUser', 'UTC');

    // Rejected values via API
    const invalidPayloads: unknown[] = [
      { minimumMinutes: 0 },
      { minimumMinutes: 1441 },
      { minimumMinutes: -1 },
      { minimumMinutes: 1.5 },
      { minimumMinutes: '30' },
      { minimumMinutes: null },
      {},
      { minimumMinutes: 1e309 },
    ];
    for (const payload of invalidPayloads) {
      const res = await request(app)
        .put('/api/study/streak/minimum')
        .set('Cookie', cookie)
        .send(payload as object);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
    }

    // NaN rejected at service boundary (JSON serializes NaN as null)
    await expect(studyService.setStreakMinimum(userId, 'UTC', Number.NaN)).rejects.toThrow(
      ValidationError,
    );

    // Non-JSON body rejected
    const nonJsonRes = await request(app)
      .put('/api/study/streak/minimum')
      .set('Cookie', cookie)
      .set('Content-Type', 'text/plain')
      .send('minimumMinutes=30');
    expect(nonJsonRes.status).toBe(415);

    // Boundary 1 accepted
    const min1Res = await request(app)
      .put('/api/study/streak/minimum')
      .set('Cookie', cookie)
      .send({ minimumMinutes: 1, extraField: 'ignored', user_id: '00000000-0000-0000-0000-000000000000' });
    expect(min1Res.status).toBe(200);
    expect(min1Res.body.minimum).toEqual({ minutes: 1, effectiveFrom: '2026-11-28' });

    // Boundary 1440 accepted
    const maxRes = await request(app)
      .put('/api/study/streak/minimum')
      .set('Cookie', cookie)
      .send({ minimumMinutes: 1440 });
    expect(maxRes.status).toBe(200);
    expect(maxRes.body.minimum).toEqual({ minutes: 1440, effectiveFrom: '2026-11-28' });
  });

  // ── C.1 & C.2. Segment summation, midnight split, and ignoring open segments ─

  it('C.1 & C.2. sums multiple segments/sessions per Day, counts midnight pieces separately, and ignores running segments', async () => {
    const { app } = await buildTestApp(new FixedClock('2026-11-28T10:00:00.000Z'));
    const { cookie, userId } = await createSignedInStudent(app, 'sum@example.com', 'SumUser', 'UTC');

    // Set minimum 30 starting on 2026-11-27
    await pool.query(
      `INSERT INTO streak_settings (user_id, min_minutes, effective_from) VALUES ($1, 30, '2026-11-27')`,
      [userId],
    );

    // Day 1 (2026-11-27): one session with midnight piece = 30 min
    const s1 = await insertClosedSegment(userId, '2026-11-27', 30);
    // Day 2 (2026-11-28): second piece of s1 = 20 min + another session = 10 min => 30 min total
    await insertClosedSegment(userId, '2026-11-28', 20, s1);
    await insertClosedSegment(userId, '2026-11-28', 10);
    // Running segment on today (minutes = NULL) must be ignored
    await insertClosedSegment(userId, '2026-11-28', null);

    const res = await request(app).get('/api/study/streak').set('Cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.body.todayMinutes).toBe(30);
    expect(res.body.todayMet).toBe(true);
    expect(res.body.currentStreak).toBe(2);
    expect(res.body.streakEndsOn).toBe('today');
  });

  // ── C.3. Same-Day double change and later-Day change ───────────────────────

  it('C.3. replaces same-Day minimum on double change and adds a new row on a later Day', async () => {
    const clock = new FixedClock('2026-11-27T10:00:00.000Z');
    const { app } = await buildTestApp(clock);
    const { cookie, userId } = await createSignedInStudent(app, 'hist@example.com', 'HistUser', 'UTC');

    await request(app)
      .put('/api/study/streak/minimum')
      .set('Cookie', cookie)
      .send({ minimumMinutes: 20 });
    await request(app)
      .put('/api/study/streak/minimum')
      .set('Cookie', cookie)
      .send({ minimumMinutes: 45 });

    const day1Rows = await pool.query<{ effective_from: string; min_minutes: number }>(
      `SELECT effective_from::text AS effective_from, min_minutes FROM streak_settings WHERE user_id = $1 ORDER BY effective_from`,
      [userId],
    );
    expect(day1Rows.rows).toEqual([{ effective_from: '2026-11-27', min_minutes: 45 }]);

    // Next day: change to 60 -> earlier row remains 45 (re-sign in because JWT expires after 1 hour)
    clock.set('2026-11-28T10:00:00.000Z');
    const signInDay2 = await request(app)
      .post('/api/auth/sign-in')
      .send({ email: 'hist@example.com', password: 'password123' });
    expect(signInDay2.status).toBe(200);
    const day2Cookie = getAccessCookie(signInDay2);

    const day2Put = await request(app)
      .put('/api/study/streak/minimum')
      .set('Cookie', day2Cookie)
      .send({ minimumMinutes: 60 });
    expect(day2Put.status).toBe(200);

    const bothRows = await pool.query<{ effective_from: string; min_minutes: number }>(
      `SELECT effective_from::text AS effective_from, min_minutes FROM streak_settings WHERE user_id = $1 ORDER BY effective_from`,
      [userId],
    );
    expect(bothRows.rows).toEqual([
      { effective_from: '2026-11-27', min_minutes: 45 },
      { effective_from: '2026-11-28', min_minutes: 60 },
    ]);
  });

  // ── C.4. Today follows Student timezone (including DST) ───────────────────

  it('C.4. derives today from the Student timezone near day boundary (Asia/Karachi vs America/New_York)', async () => {
    // 2026-06-15T20:00:00Z is:
    // - 2026-06-16 01:00 in Asia/Karachi (PKT, UTC+5)
    // - 2026-06-15 16:00 in America/New_York (EDT, UTC-4, DST active)
    const clock = new FixedClock('2026-06-15T20:00:00.000Z');
    const { app } = await buildTestApp(clock);

    const pktStudent = await createSignedInStudent(app, 'pkt@example.com', 'PktUser', 'Asia/Karachi');
    const nyStudent = await createSignedInStudent(app, 'ny@example.com', 'NyUser', 'America/New_York');

    await insertClosedSegment(pktStudent.userId, '2026-06-16', 25);
    await insertClosedSegment(nyStudent.userId, '2026-06-15', 40);

    await request(app).put('/api/study/streak/minimum').set('Cookie', pktStudent.cookie).send({ minimumMinutes: 20 });
    await request(app).put('/api/study/streak/minimum').set('Cookie', nyStudent.cookie).send({ minimumMinutes: 30 });

    const pktRes = await request(app).get('/api/study/streak').set('Cookie', pktStudent.cookie);
    expect(pktRes.body.localDate).toBe('2026-06-16');
    expect(pktRes.body.todayMinutes).toBe(25);
    expect(pktRes.body.todayMet).toBe(true);
    expect(pktRes.body.currentStreak).toBe(1);

    const nyRes = await request(app).get('/api/study/streak').set('Cookie', nyStudent.cookie);
    expect(nyRes.body.localDate).toBe('2026-06-15');
    expect(nyRes.body.todayMinutes).toBe(40);
    expect(nyRes.body.todayMet).toBe(true);
    expect(nyRes.body.currentStreak).toBe(1);
  });

  // ── C.5. Timezone change keeps dates and exposes future row as nextMinimum ─

  it('C.5. preserves stored local_date and effective_from on timezone change and shows future row as nextMinimum', async () => {
    // At 2026-11-28T20:00:00Z:
    // Asia/Karachi is 2026-11-29 01:00 -> effective_from = 2026-11-29
    // America/New_York is 2026-11-28 15:00 -> after westward change, today = 2026-11-28
    const clock = new FixedClock('2026-11-28T20:00:00.000Z');
    const { app } = await buildTestApp(clock);
    const { cookie, userId } = await createSignedInStudent(app, 'tz@example.com', 'TzUser', 'Asia/Karachi');

    await request(app).put('/api/study/streak/minimum').set('Cookie', cookie).send({ minimumMinutes: 30 });
    await insertClosedSegment(userId, '2026-11-29', 35);

    const tzRes = await request(app)
      .patch('/api/profile/timezone')
      .set('Cookie', cookie)
      .send({ timezone: 'America/New_York' });
    expect(tzRes.status).toBe(200);

    const afterRes = await request(app).get('/api/study/streak').set('Cookie', cookie);
    expect(afterRes.status).toBe(200);
    expect(afterRes.body.localDate).toBe('2026-11-28');
    expect(afterRes.body.minimum).toBeNull();
    expect(afterRes.body.nextMinimum).toEqual({ minutes: 30, effectiveFrom: '2026-11-29' });
    expect(afterRes.body.todayMinutes).toBe(0);
    expect(afterRes.body.todayMet).toBe(false);
    expect(afterRes.body.currentStreak).toBe(0);
  });

  // ── C.6, C.7, C.8, C.9, C.10 ─────────────────────────────────────────────

  it('C.6. isolates segments and settings per Student', async () => {
    const { app } = await buildTestApp();
    const s1 = await createSignedInStudent(app, 'u1@example.com', 'StudentOne', 'UTC');
    const s2 = await createSignedInStudent(app, 'u2@example.com', 'StudentTwo', 'UTC');

    await request(app).put('/api/study/streak/minimum').set('Cookie', s1.cookie).send({ minimumMinutes: 10 });
    await insertClosedSegment(s1.userId, '2026-11-28', 100);

    const s2Res = await request(app).get('/api/study/streak').set('Cookie', s2.cookie);
    expect(s2Res.body.minimum).toBeNull();
    expect(s2Res.body.todayMinutes).toBe(0);
    expect(s2Res.body.currentStreak).toBe(0);
  });

  it('C.7. rejects unauthenticated requests and returns 409 PROFILE_INCOMPLETE before profile setup', async () => {
    const { app } = await buildTestApp();

    const unauthGet = await request(app).get('/api/study/streak');
    expect(unauthGet.status).toBe(401);

    const unauthPut = await request(app).put('/api/study/streak/minimum').send({ minimumMinutes: 30 });
    expect(unauthPut.status).toBe(401);

    const signUpRes = await request(app)
      .post('/api/auth/sign-up')
      .send({ email: 'incomplete@example.com', password: 'password123' });
    const cookie = getAccessCookie(signUpRes);

    const incompleteGet = await request(app).get('/api/study/streak').set('Cookie', cookie);
    expect(incompleteGet.status).toBe(409);
    expect(incompleteGet.body.code).toBe('PROFILE_INCOMPLETE');
  });

  it('C.8. makes zero EconomyService calls and leaves wallets & economy_transactions unchanged', async () => {
    const { app, economyCalls, innerEconomy } = await buildTestApp();
    const { cookie, userId } = await createSignedInStudent(app, 'nomoney@example.com', 'NoMoney', 'UTC');

    // Clear the initial createWallet call recorded during sign-up provisioning
    economyCalls.length = 0;

    await insertClosedSegment(userId, '2026-11-27', 60);
    await insertClosedSegment(userId, '2026-11-28', 60);
    await pool.query(
      `INSERT INTO streak_settings (user_id, min_minutes, effective_from) VALUES ($1, 30, '2026-11-27')`,
      [userId],
    );

    await request(app).put('/api/study/streak/minimum').set('Cookie', cookie).send({ minimumMinutes: 30 });
    const getRes = await request(app).get('/api/study/streak').set('Cookie', cookie);
    expect(getRes.body.currentStreak).toBe(2);

    expect(economyCalls).toEqual([]);
    expect(innerEconomy.getWalletState(userId)).toEqual({
      pointsBalance: 0,
      reservedPoints: 0,
      coinsBalance: 0,
    });
    const ledger = await pool.query(`SELECT COUNT(*)::int AS c FROM economy_transactions WHERE user_id = $1`, [userId]);
    expect(ledger.rows[0]?.c).toBe(0);
  });

  it('C.9 & C.10. GET matches documented shape for all 3 cases, uses config limits, and PUT is idempotent', async () => {
    const { app } = await buildTestApp(new FixedClock('2026-11-28T10:00:00.000Z'));
    const { cookie, userId } = await createSignedInStudent(app, 'shape@example.com', 'ShapeUser', 'UTC');

    // Case 1: no minimum set
    const noneRes = await request(app).get('/api/study/streak').set('Cookie', cookie);
    expect(noneRes.status).toBe(200);
    expect(noneRes.body).toEqual({
      localDate: '2026-11-28',
      limits: {
        minimumMinutes: {
          min: DOMAIN_CONFIG.STREAK_MIN_MINUTES,
          max: DOMAIN_CONFIG.STREAK_MAX_MINUTES,
        },
      },
      minimum: null,
      nextMinimum: null,
      todayMinutes: 0,
      todayMet: false,
      currentStreak: 0,
      streakEndsOn: null,
    });

    // Case 2: minimum set, yesterday met, today unmet
    await pool.query(
      `INSERT INTO streak_settings (user_id, min_minutes, effective_from) VALUES ($1, 30, '2026-11-27')`,
      [userId],
    );
    await insertClosedSegment(userId, '2026-11-27', 40);
    await insertClosedSegment(userId, '2026-11-28', 12);

    const unmetRes = await request(app).get('/api/study/streak').set('Cookie', cookie);
    expect(unmetRes.status).toBe(200);
    expect(unmetRes.body).toEqual({
      localDate: '2026-11-28',
      limits: { minimumMinutes: { min: 1, max: 1440 } },
      minimum: { minutes: 30, effectiveFrom: '2026-11-27' },
      nextMinimum: null,
      todayMinutes: 12,
      todayMet: false,
      currentStreak: 1,
      streakEndsOn: 'yesterday',
    });

    // Case 3: PUT lowers today's minimum to 12 -> today met, PUT returns same body as GET & is idempotent
    const put1 = await request(app)
      .put('/api/study/streak/minimum')
      .set('Cookie', cookie)
      .send({ minimumMinutes: 12 });
    const put2 = await request(app)
      .put('/api/study/streak/minimum')
      .set('Cookie', cookie)
      .send({ minimumMinutes: 12 });
    const getAfter = await request(app).get('/api/study/streak').set('Cookie', cookie);

    expect(put1.status).toBe(200);
    expect(put1.body).toEqual({
      localDate: '2026-11-28',
      limits: { minimumMinutes: { min: 1, max: 1440 } },
      minimum: { minutes: 12, effectiveFrom: '2026-11-28' },
      nextMinimum: null,
      todayMinutes: 12,
      todayMet: true,
      currentStreak: 2,
      streakEndsOn: 'today',
    });
    expect(put2.body).toEqual(put1.body);
    expect(getAfter.body).toEqual(put1.body);
  });
});
