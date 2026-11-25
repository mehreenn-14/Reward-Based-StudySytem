import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import request from 'supertest';
import { InMemoryEconomyService } from '../src/economy/index.js';
import { createApp } from '../src/presentation/app.js';
import {
  ACCESS_TOKEN_COOKIE,
  REFRESH_COOKIE_PATH,
  REFRESH_TOKEN_COOKIE,
} from '../src/presentation/middleware/cookies.js';
import { createLocalJoseJwtVerifier } from '../src/presentation/middleware/jwt-verifier.js';
import { NoopReminderService } from '../src/reminder/index.js';
import { FixedClock } from '../src/shared/clock.js';
import { createUserService, FakeAuthGateway } from '../src/user/index.js';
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

function extractCookiePair(setCookies: string[], name: string): string {
  const match = setCookies.find((c) => c.startsWith(`${name}=`));
  if (!match) {
    throw new Error(`Cookie "${name}" not found in Set-Cookie headers`);
  }
  return match.split(';')[0]!;
}

describe('S1 Authentication routes, cookies, JWT verification, and password recovery (CON-001, AC-015, AC-023, ADR-005)', () => {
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
    passwordPolicy?: (password: string) => string | null;
  } = {}) {
    const clock = options.clock ?? new FixedClock('2026-11-25T10:00:00.000Z');
    const authGateway = await FakeAuthGateway.create({
      clock,
      passwordPolicy: options.passwordPolicy,
    });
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
      jwtVerifier,
      mountApiRoutes(router) {
        router.get('/tasks-probe', (req, res) => {
          res.status(200).json({ context: req.context });
        });
      },
    });

    return { app, clock, authGateway, economyService, userService };
  }

  it('blocks a visitor without a valid session from every protected route (AC-015)', async () => {
    const { app, authGateway, clock } = await buildTestApp();

    for (const check of [
      request(app).get('/api/me'),
      request(app).post('/api/profile/setup').send({ displayName: 'Alice', timezone: 'UTC' }),
      request(app).patch('/api/profile/timezone').send({ timezone: 'Asia/Karachi' }),
      request(app).get('/api/tasks-probe'),
    ]) {
      const res = await check;
      expect(res.status).toBe(401);
      expect(res.body.code).toBe('UNAUTHORIZED');
    }

    // Tampered token rejected
    const signUpRes = await request(app)
      .post('/api/auth/sign-up')
      .send({ email: 'alice@example.com', password: 'password123' });
    expect(signUpRes.status).toBe(201);
    const accessPair = extractCookiePair(getSetCookies(signUpRes), ACCESS_TOKEN_COOKIE);

    const tamperedRes = await request(app)
      .get('/api/me')
      .set('Cookie', `${accessPair}tampered`);
    expect(tamperedRes.status).toBe(401);
    expect(tamperedRes.body.code).toBe('UNAUTHORIZED');

    // Wrong audience rejected by jose
    const wrongAudToken = await authGateway.mintToken({
      sub: 'sub-wrong-aud',
      email: 'aud@example.com',
      aud: 'anon',
    });
    const wrongAudRes = await request(app)
      .get('/api/me')
      .set('Cookie', `${ACCESS_TOKEN_COOKIE}=${wrongAudToken}`);
    expect(wrongAudRes.status).toBe(401);
    expect(wrongAudRes.body.code).toBe('UNAUTHORIZED');

    // Expired JWT rejected by jose when clock advances past exp
    clock.advanceMinutes(61);
    const expiredRes = await request(app).get('/api/me').set('Cookie', accessPair);
    expect(expiredRes.status).toBe(401);
    expect(expiredRes.body.code).toBe('UNAUTHORIZED');
  });

  it('signs up, signs in, refreshes, and clears both cookies on sign-out without leaking tokens in JSON (ADR-005)', async () => {
    const { app } = await buildTestApp();

    const signUpRes = await request(app)
      .post('/api/auth/sign-up')
      .send({ email: 'student@example.com', password: 'secret-password' });
    expect(signUpRes.status).toBe(201);
    expect(signUpRes.body).toEqual({ authenticated: true });
    expect(signUpRes.body.accessToken).toBeUndefined();
    expect(signUpRes.body.refreshToken).toBeUndefined();

    const signUpCookies = getSetCookies(signUpRes);
    const accessCookieHeader = signUpCookies.find((c) => c.startsWith(`${ACCESS_TOKEN_COOKIE}=`))!;
    const refreshCookieHeader = signUpCookies.find((c) => c.startsWith(`${REFRESH_TOKEN_COOKIE}=`))!;

    expect(accessCookieHeader).toContain('HttpOnly');
    expect(accessCookieHeader).toContain('SameSite=Lax');
    expect(accessCookieHeader).toContain('Path=/');
    expect(accessCookieHeader).not.toContain('Secure');

    expect(refreshCookieHeader).toContain('HttpOnly');
    expect(refreshCookieHeader).toContain('SameSite=Lax');
    expect(refreshCookieHeader).toContain(`Path=${REFRESH_COOKIE_PATH}`);
    expect(refreshCookieHeader).not.toContain('Secure');

    // Duplicate email rejected
    const dupRes = await request(app)
      .post('/api/auth/sign-up')
      .send({ email: 'student@example.com', password: 'secret-password' });
    expect(dupRes.status).toBe(409);
    expect(dupRes.body.code).toBe('EMAIL_ALREADY_REGISTERED');

    // Wrong password rejected on sign-in
    const badLoginRes = await request(app)
      .post('/api/auth/sign-in')
      .send({ email: 'student@example.com', password: 'wrong-password' });
    expect(badLoginRes.status).toBe(401);
    expect(badLoginRes.body.code).toBe('INVALID_CREDENTIALS');

    // Valid sign-in issues fresh cookies
    const signInRes = await request(app)
      .post('/api/auth/sign-in')
      .send({ email: 'student@example.com', password: 'secret-password' });
    expect(signInRes.status).toBe(200);
    expect(signInRes.body).toEqual({ authenticated: true });

    const refreshPair = extractCookiePair(getSetCookies(signInRes), REFRESH_TOKEN_COOKIE);

    // Refresh without refresh cookie rejected
    const noCookieRefresh = await request(app).post('/api/auth/refresh').send({});
    expect(noCookieRefresh.status).toBe(401);

    // Refresh with valid refresh cookie rotates tokens
    const refreshRes = await request(app)
      .post('/api/auth/refresh')
      .set('Cookie', refreshPair)
      .send({});
    expect(refreshRes.status).toBe(200);
    expect(refreshRes.body).toEqual({ authenticated: true });
    const rotatedCookies = getSetCookies(refreshRes);
    const newAccessPair = extractCookiePair(rotatedCookies, ACCESS_TOKEN_COOKIE);

    // Rotated access token works on /api/me
    const meRes = await request(app).get('/api/me').set('Cookie', newAccessPair);
    expect(meRes.status).toBe(200);
    expect(meRes.body.email).toBe('student@example.com');

    // Reusing old refresh token is rejected
    const replayRefresh = await request(app)
      .post('/api/auth/refresh')
      .set('Cookie', refreshPair)
      .send({});
    expect(replayRefresh.status).toBe(401);

    // Sign-out clears BOTH cookies with matching paths
    const signOutRes = await request(app).post('/api/auth/sign-out').send({});
    expect(signOutRes.status).toBe(200);
    expect(signOutRes.body).toEqual({ authenticated: false });

    const clearedCookies = getSetCookies(signOutRes);
    const clearedAccess = clearedCookies.find((c) => c.startsWith(`${ACCESS_TOKEN_COOKIE}=`))!;
    const clearedRefresh = clearedCookies.find((c) => c.startsWith(`${REFRESH_TOKEN_COOKIE}=`))!;

    expect(clearedAccess).toContain(`${ACCESS_TOKEN_COOKIE}=;`);
    expect(clearedAccess).toContain('Path=/');
    expect(clearedAccess).toContain('Expires=Thu, 01 Jan 1970 00:00:00 GMT');

    expect(clearedRefresh).toContain(`${REFRESH_TOKEN_COOKIE}=;`);
    expect(clearedRefresh).toContain(`Path=${REFRESH_COOKIE_PATH}`);
    expect(clearedRefresh).toContain('Expires=Thu, 01 Jan 1970 00:00:00 GMT');
  });

  it('sets the Secure attribute when cookieSecure=true and rejects non-JSON state-changing requests', async () => {
    const { app } = await buildTestApp({ cookieSecure: true });

    // Non-JSON POST rejected with 415 (CSRF protection, ADR-005)
    const formRes = await request(app)
      .post('/api/auth/sign-in')
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send('email=a@example.com&password=secret');
    expect(formRes.status).toBe(415);
    expect(formRes.body.code).toBe('UNSUPPORTED_MEDIA_TYPE');

    const signUpRes = await request(app)
      .post('/api/auth/sign-up')
      .send({ email: 'secure@example.com', password: 'password123' });
    expect(signUpRes.status).toBe(201);
    for (const cookie of getSetCookies(signUpRes)) {
      expect(cookie).toContain('Secure');
    }
  });

  it('passes Supabase password-policy rejections through as 400 with provider message', async () => {
    const { app } = await buildTestApp({
      passwordPolicy: (pw) =>
        pw.length < 6 ? 'Password should be at least 6 characters.' : null,
    });

    const res = await request(app)
      .post('/api/auth/sign-up')
      .send({ email: 'policy@example.com', password: '123' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('AUTH_POLICY_ERROR');
    expect(res.body.message).toBe('Password should be at least 6 characters.');
  });

  it('allows a recovery link to be used once and rejects already-used or expired links (AC-023)', async () => {
    const clock = new FixedClock('2026-11-25T10:00:00.000Z');
    const { app, authGateway } = await buildTestApp({ clock });

    await request(app)
      .post('/api/auth/sign-up')
      .send({ email: 'recover@example.com', password: 'old-password' })
      .expect(201);

    // Request password recovery
    const recoverRes = await request(app)
      .post('/api/auth/recover')
      .send({ email: 'recover@example.com' });
    expect(recoverRes.status).toBe(200);
    expect(recoverRes.body).toEqual({ sent: true });

    const firstRecovery = authGateway.getLastRecovery('recover@example.com');
    expect(firstRecovery).toBeDefined();
    expect(firstRecovery!.redirectTo).toBe('http://localhost:5173/reset-password');

    // First use succeeds
    const updateRes = await request(app)
      .post('/api/auth/update-password')
      .send({ recoveryToken: firstRecovery!.token, newPassword: 'new-password' });
    expect(updateRes.status).toBe(200);
    expect(updateRes.body).toEqual({ updated: true });

    // Old password rejected, new password accepted
    await request(app)
      .post('/api/auth/sign-in')
      .send({ email: 'recover@example.com', password: 'old-password' })
      .expect(401);
    await request(app)
      .post('/api/auth/sign-in')
      .send({ email: 'recover@example.com', password: 'new-password' })
      .expect(200);

    // Second use of the same link is rejected
    const reuseRes = await request(app)
      .post('/api/auth/update-password')
      .send({ recoveryToken: firstRecovery!.token, newPassword: 'another-password' });
    expect(reuseRes.status).toBe(400);
    expect(reuseRes.body.code).toBe('INVALID_RECOVERY_TOKEN');

    // Request a new recovery link and let it expire
    await request(app)
      .post('/api/auth/recover')
      .send({ email: 'recover@example.com' })
      .expect(200);
    const secondRecovery = authGateway.getLastRecovery('recover@example.com')!;
    expect(secondRecovery.token).not.toBe(firstRecovery!.token);

    clock.advanceMinutes(61);
    const expiredRes = await request(app)
      .post('/api/auth/update-password')
      .send({ recoveryToken: secondRecovery.token, newPassword: 'late-password' });
    expect(expiredRes.status).toBe(400);
    expect(expiredRes.body.code).toBe('INVALID_RECOVERY_TOKEN');
  });
});
