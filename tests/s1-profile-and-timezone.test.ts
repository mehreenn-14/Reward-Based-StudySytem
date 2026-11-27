import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import request from 'supertest';
import { InMemoryEconomyService } from '../src/economy/index.js';
import { createApp } from '../src/presentation/app.js';
import { ACCESS_TOKEN_COOKIE } from '../src/presentation/middleware/cookies.js';
import { createLocalJoseJwtVerifier } from '../src/presentation/middleware/jwt-verifier.js';
import { NoopReminderService } from '../src/reminder/index.js';
import { FixedClock } from '../src/shared/clock.js';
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

class SpyReminderService extends NoopReminderService {
  readonly calls: Array<{ userId: string; newTimezone: string }> = [];
  shouldThrow = false;

  async rescheduleForTimezoneChange(
    tx: Tx,
    userId: string,
    newTimezone: string,
  ): Promise<void> {
    // Verify tx is a live database transaction handle
    await tx.query('SELECT 1');
    if (this.shouldThrow) {
      throw new Error('Simulated ReminderService failure');
    }
    this.calls.push({ userId, newTimezone });
  }
}

describe('S1 Provisioning, profile setup, display-name uniqueness, and timezone change (BR-017, AC-019, ADR-001, ADR-003, ADR-005)', () => {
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

  async function buildTestApp(clock = new FixedClock('2026-11-25T10:00:00.000Z')) {
    const authGateway = await FakeAuthGateway.create({ clock });
    const economyService = new InMemoryEconomyService(clock);
    const reminderService = new SpyReminderService();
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
      jwtVerifier,
      mountApiRoutes(router) {
        router.get('/tasks-probe', (req, res) => {
          res.status(200).json({ context: req.context });
        });
      },
    });

    return { app, clock, authGateway, economyService, reminderService, userService };
  }

  async function signUpAndGetCookie(
    app: ReturnType<typeof createApp>,
    email: string,
    password = 'password123',
  ): Promise<string> {
    const res = await request(app).post('/api/auth/sign-up').send({ email, password });
    expect(res.status).toBe(201);
    return getAccessCookie(res);
  }

  it('provisions profile and wallet idempotently on first request and enforces 409 PROFILE_INCOMPLETE before setup', async () => {
    const { app, economyService } = await buildTestApp();
    const cookie = await signUpAndGetCookie(app, 'newuser@example.com');

    // Concurrent first authenticated requests provision exactly once
    const [me1, me2] = await Promise.all([
      request(app).get('/api/me').set('Cookie', cookie),
      request(app).get('/api/me').set('Cookie', cookie),
    ]);

    expect(me1.status).toBe(200);
    expect(me2.status).toBe(200);
    expect(me1.body.id).toBe(me2.body.id);
    expect(me1.body.email).toBe('newuser@example.com');
    expect(me1.body.displayName).toBeNull();
    expect(me1.body.userTimezone).toBe('UTC');
    expect(me1.body.profileComplete).toBe(false);

    // Wallet was created in EconomyService during provisioning
    expect(economyService.getWalletState(me1.body.id)).toEqual({
      pointsBalance: 0,
      reservedPoints: 0,
      coinsBalance: 0,
    });

    // Only /api/me and /api/profile/setup are allowed before setup; everything else gets 409 PROFILE_INCOMPLETE
    const probeRes = await request(app).get('/api/tasks-probe').set('Cookie', cookie);
    expect(probeRes.status).toBe(409);
    expect(probeRes.body.code).toBe('PROFILE_INCOMPLETE');

    const tzRes = await request(app)
      .patch('/api/profile/timezone')
      .set('Cookie', cookie)
      .send({ timezone: 'Asia/Karachi' });
    expect(tzRes.status).toBe(409);
    expect(tzRes.body.code).toBe('PROFILE_INCOMPLETE');

    // Complete setup
    const setupRes = await request(app)
      .post('/api/profile/setup')
      .set('Cookie', cookie)
      .send({ displayName: 'NewStudent', timezone: 'Asia/Karachi' });
    expect(setupRes.status).toBe(200);
    expect(setupRes.body.displayName).toBe('NewStudent');
    expect(setupRes.body.userTimezone).toBe('Asia/Karachi');
    expect(setupRes.body.profileComplete).toBe(true);
    expect(setupRes.body.timezoneChangedAt).toBeNull();

    // Protected route now succeeds with the confirmed timezone in request context
    const afterProbeRes = await request(app).get('/api/tasks-probe').set('Cookie', cookie);
    expect(afterProbeRes.status).toBe(200);
    expect(afterProbeRes.body.context).toEqual({
      userId: me1.body.id,
      userTimezone: 'Asia/Karachi',
      userEmail: 'newuser@example.com',
      profileComplete: true,
    });

    // Second setup attempt is rejected
    const repeatSetup = await request(app)
      .post('/api/profile/setup')
      .set('Cookie', cookie)
      .send({ displayName: 'OtherName', timezone: 'UTC' });
    expect(repeatSetup.status).toBe(409);
    expect(repeatSetup.body.code).toBe('PROFILE_ALREADY_COMPLETE');
  });

  it('enforces display name length BVA (2, 3, 20, 21 characters) and IANA timezone validation (BR-017, AC-019)', async () => {
    const { app } = await buildTestApp();
    const cookieA = await signUpAndGetCookie(app, 'bva-a@example.com');
    const cookieB = await signUpAndGetCookie(app, 'bva-b@example.com');

    // 2 characters rejected
    const len2 = await request(app)
      .post('/api/profile/setup')
      .set('Cookie', cookieA)
      .send({ displayName: 'ab', timezone: 'UTC' });
    expect(len2.status).toBe(400);
    expect(len2.body.code).toBe('VALIDATION_ERROR');

    // 21 characters rejected
    const len21 = await request(app)
      .post('/api/profile/setup')
      .set('Cookie', cookieA)
      .send({ displayName: 'a'.repeat(21), timezone: 'UTC' });
    expect(len21.status).toBe(400);
    expect(len21.body.code).toBe('VALIDATION_ERROR');

    // Whitespace-only rejected
    const spaces = await request(app)
      .post('/api/profile/setup')
      .set('Cookie', cookieA)
      .send({ displayName: '   ', timezone: 'UTC' });
    expect(spaces.status).toBe(400);

    // Invalid timezone rejected
    const badTz = await request(app)
      .post('/api/profile/setup')
      .set('Cookie', cookieA)
      .send({ displayName: 'abc', timezone: 'Not/A_Real_Zone' });
    expect(badTz.status).toBe(400);
    expect(badTz.body.code).toBe('VALIDATION_ERROR');

    // 3 characters accepted
    const len3 = await request(app)
      .post('/api/profile/setup')
      .set('Cookie', cookieA)
      .send({ displayName: 'abc', timezone: 'UTC' });
    expect(len3.status).toBe(200);
    expect(len3.body.displayName).toBe('abc');

    // 20 characters accepted
    const len20 = await request(app)
      .post('/api/profile/setup')
      .set('Cookie', cookieB)
      .send({ displayName: 'x'.repeat(20), timezone: 'America/New_York' });
    expect(len20.status).toBe(200);
    expect(len20.body.displayName).toBe('x'.repeat(20));
  });

  it('rejects duplicate display names ignoring case, sequentially and under concurrent sign-ups (BR-017, AC-019, ADR-005)', async () => {
    const { app } = await buildTestApp();
    const cookie1 = await signUpAndGetCookie(app, 'u1@example.com');
    const cookie2 = await signUpAndGetCookie(app, 'u2@example.com');

    // Sequential case-insensitive duplicate
    const first = await request(app)
      .post('/api/profile/setup')
      .set('Cookie', cookie1)
      .send({ displayName: 'Alice', timezone: 'UTC' });
    expect(first.status).toBe(200);

    const dup = await request(app)
      .post('/api/profile/setup')
      .set('Cookie', cookie2)
      .send({ displayName: 'aLiCe', timezone: 'UTC' });
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe('DISPLAY_NAME_TAKEN');

    // Concurrent race between two newly signed-up students claiming the same name in different cases
    const cookie3 = await signUpAndGetCookie(app, 'race1@example.com');
    const cookie4 = await signUpAndGetCookie(app, 'race2@example.com');

    // Provision both first so the race hits the unique display_name index simultaneously
    await Promise.all([
      request(app).get('/api/me').set('Cookie', cookie3).expect(200),
      request(app).get('/api/me').set('Cookie', cookie4).expect(200),
    ]);

    const [r1, r2] = await Promise.all([
      request(app)
        .post('/api/profile/setup')
        .set('Cookie', cookie3)
        .send({ displayName: 'StudyPro', timezone: 'UTC' }),
      request(app)
        .post('/api/profile/setup')
        .set('Cookie', cookie4)
        .send({ displayName: 'studypro', timezone: 'UTC' }),
    ]);

    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    const loser = r1.status === 409 ? r1 : r2;
    expect(loser.body.code).toBe('DISPLAY_NAME_TAKEN');
  });

  it('enforces the 24-hour timezone-change limit after setup and calls ReminderService in the same transaction (ADR-003, ADR-005)', async () => {
    const clock = new FixedClock('2026-11-25T10:00:00.000Z');
    const { app, reminderService } = await buildTestApp(clock);
    const cookie = await signUpAndGetCookie(app, 'tz@example.com');

    // Profile setup does not start the 24-hour cooldown
    const setupRes = await request(app)
      .post('/api/profile/setup')
      .set('Cookie', cookie)
      .send({ displayName: 'TimeKeeper', timezone: 'UTC' });
    expect(setupRes.status).toBe(200);
    const userId: string = setupRes.body.id;

    // Invalid IANA timezone rejected before touching DB or ReminderService
    const badTz = await request(app)
      .patch('/api/profile/timezone')
      .set('Cookie', cookie)
      .send({ timezone: 'Mars/Olympus' });
    expect(badTz.status).toBe(400);
    expect(badTz.body.code).toBe('VALIDATION_ERROR');
    expect(reminderService.calls).toHaveLength(0);

    // First explicit timezone change succeeds immediately after setup
    const firstChange = await request(app)
      .patch('/api/profile/timezone')
      .set('Cookie', cookie)
      .send({ timezone: 'Asia/Karachi' });
    expect(firstChange.status).toBe(200);
    expect(firstChange.body.userTimezone).toBe('Asia/Karachi');
    expect(firstChange.body.timezoneChangedAt).toBe('2026-11-25T10:00:00.000Z');
    expect(reminderService.calls).toEqual([{ userId, newTimezone: 'Asia/Karachi' }]);

    // Request context reflects new timezone immediately
    const probe = await request(app).get('/api/tasks-probe').set('Cookie', cookie);
    expect(probe.status).toBe(200);
    expect(probe.body.context.userTimezone).toBe('Asia/Karachi');

    // Second change 23h 59m later is rejected with 409 TIMEZONE_CHANGE_TOO_SOON
    // (Sign in again after advancing clock past the 1-hour access token TTL)
    clock.advanceMinutes(24 * 60 - 1);
    const refreshedLogin = await request(app)
      .post('/api/auth/sign-in')
      .send({ email: 'tz@example.com', password: 'password123' });
    expect(refreshedLogin.status).toBe(200);
    const freshCookie = getAccessCookie(refreshedLogin);

    const tooSoon = await request(app)
      .patch('/api/profile/timezone')
      .set('Cookie', freshCookie)
      .send({ timezone: 'Europe/London' });
    expect(tooSoon.status).toBe(409);
    expect(tooSoon.body.code).toBe('TIMEZONE_CHANGE_TOO_SOON');
    expect(reminderService.calls).toHaveLength(1);

    // At exactly 24h, if ReminderService fails inside the transaction, the DB update rolls back
    clock.advanceMinutes(1);
    reminderService.shouldThrow = true;
    const failedTx = await request(app)
      .patch('/api/profile/timezone')
      .set('Cookie', freshCookie)
      .send({ timezone: 'Europe/London' });
    expect(failedTx.status).toBe(500);

    const afterRollback = await request(app).get('/api/me').set('Cookie', freshCookie);
    expect(afterRollback.body.userTimezone).toBe('Asia/Karachi');
    expect(afterRollback.body.timezoneChangedAt).toBe('2026-11-25T10:00:00.000Z');

    // Once ReminderService succeeds at >= 24h, the timezone change commits
    reminderService.shouldThrow = false;
    const secondChange = await request(app)
      .patch('/api/profile/timezone')
      .set('Cookie', freshCookie)
      .send({ timezone: 'Europe/London' });
    expect(secondChange.status).toBe(200);
    expect(secondChange.body.userTimezone).toBe('Europe/London');
    expect(secondChange.body.timezoneChangedAt).toBe('2026-11-26T10:00:00.000Z');
    expect(reminderService.calls).toEqual([
      { userId, newTimezone: 'Asia/Karachi' },
      { userId, newTimezone: 'Europe/London' },
    ]);
  });
});
