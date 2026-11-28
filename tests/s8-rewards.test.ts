import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import request from 'supertest';
import { InMemoryEconomyService } from '../src/economy/index.js';
import { createApp } from '../src/presentation/app.js';
import { ACCESS_TOKEN_COOKIE } from '../src/presentation/middleware/cookies.js';
import { createLocalJoseJwtVerifier } from '../src/presentation/middleware/jwt-verifier.js';
import { NoopReminderService } from '../src/reminder/index.js';
import { createRewardService, PG_INTEGER_MAX } from '../src/reward/index.js';
import { FixedClock } from '../src/shared/clock.js';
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

describe('S8 Reward Store API and Key Checks (FR-013, BR-016, AC-016, ADR-001)', () => {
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
    const rewardService = createRewardService({ pool, economyService });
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
      rewardService,
      jwtVerifier,
    });

    return { app, clock, userService, rewardService };
  }

  async function createSignedInStudent(
    app: ReturnType<typeof createApp>,
    email: string,
    displayName: string,
    timezone = 'UTC',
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

  it('requires authentication, completed profile, and JSON content type on /api/rewards', async () => {
    const { app } = await buildTestApp();

    // Unauthenticated visitor blocked
    const unauth = await request(app).get('/api/rewards');
    expect(unauth.status).toBe(401);
    expect(unauth.body.code).toBe('UNAUTHORIZED');

    // Incomplete profile blocked with 409 PROFILE_INCOMPLETE
    const signUp = await request(app)
      .post('/api/auth/sign-up')
      .send({ email: 'incomplete-s8@example.com', password: 'password123' });
    const cookie = getAccessCookie(signUp);

    const incompleteGet = await request(app).get('/api/rewards').set('Cookie', cookie);
    expect(incompleteGet.status).toBe(409);
    expect(incompleteGet.body.code).toBe('PROFILE_INCOMPLETE');

    const incompletePost = await request(app)
      .post('/api/rewards')
      .set('Cookie', cookie)
      .send({ title: 'Coffee', cost: 15 });
    expect(incompletePost.status).toBe(409);
    expect(incompletePost.body.code).toBe('PROFILE_INCOMPLETE');

    // Non-JSON state-changing requests rejected with 415
    const nonJsonPost = await request(app)
      .post('/api/rewards')
      .set('Cookie', cookie)
      .set('Content-Type', 'text/plain')
      .send('title=Coffee');
    expect(nonJsonPost.status).toBe(415);
    expect(nonJsonPost.body.code).toBe('UNSUPPORTED_MEDIA_TYPE');

    const nonJsonDelete = await request(app)
      .delete('/api/rewards/00000000-0000-0000-0000-000000000000')
      .set('Cookie', cookie)
      .set('Content-Type', 'text/plain')
      .send('');
    expect(nonJsonDelete.status).toBe(415);
    expect(nonJsonDelete.body.code).toBe('UNSUPPORTED_MEDIA_TYPE');
  });

  it('enforces title BVA (0, 1, 100 and 101 characters) and trims whitespace on create and edit (FR-013, BR-016, AC-016)', async () => {
    const { app } = await buildTestApp();
    const { cookie } = await createSignedInStudent(app, 'title-bva@example.com', 'RewardTitle');

    // 0 characters rejected
    const len0 = await request(app)
      .post('/api/rewards')
      .set('Cookie', cookie)
      .send({ title: '', cost: 10 });
    expect(len0.status).toBe(400);
    expect(len0.body.code).toBe('VALIDATION_ERROR');

    // Whitespace-only (trims to 0) rejected
    const spaces = await request(app)
      .post('/api/rewards')
      .set('Cookie', cookie)
      .send({ title: '    ', cost: 10 });
    expect(spaces.status).toBe(400);
    expect(spaces.body.code).toBe('VALIDATION_ERROR');

    // 101 characters rejected
    const len101 = await request(app)
      .post('/api/rewards')
      .set('Cookie', cookie)
      .send({ title: 'a'.repeat(101), cost: 10 });
    expect(len101.status).toBe(400);
    expect(len101.body.code).toBe('VALIDATION_ERROR');

    // 1 character accepted (trimmed)
    const len1 = await request(app)
      .post('/api/rewards')
      .set('Cookie', cookie)
      .send({ title: '  X  ', cost: 10 });
    expect(len1.status).toBe(201);
    expect(len1.body.title).toBe('X');
    expect(len1.body.cost).toBe(10);

    // 100 characters accepted
    const title100 = 'b'.repeat(100);
    const len100 = await request(app)
      .post('/api/rewards')
      .set('Cookie', cookie)
      .send({ title: title100, cost: 25 });
    expect(len100.status).toBe(201);
    expect(len100.body.title).toBe(title100);

    // Same title BVA enforced on PATCH
    const rewardId: string = len1.body.id;

    const patchLen0 = await request(app)
      .patch(`/api/rewards/${rewardId}`)
      .set('Cookie', cookie)
      .send({ title: '' });
    expect(patchLen0.status).toBe(400);
    expect(patchLen0.body.code).toBe('VALIDATION_ERROR');

    const patchLen101 = await request(app)
      .patch(`/api/rewards/${rewardId}`)
      .set('Cookie', cookie)
      .send({ title: 'c'.repeat(101) });
    expect(patchLen101.status).toBe(400);
    expect(patchLen101.body.code).toBe('VALIDATION_ERROR');

    const patchLen100 = await request(app)
      .patch(`/api/rewards/${rewardId}`)
      .set('Cookie', cookie)
      .send({ title: `  ${'d'.repeat(100)}  ` });
    expect(patchLen100.status).toBe(200);
    expect(patchLen100.body.title).toBe('d'.repeat(100));
  });

  it('enforces cost rules: rejects 9, non-integer (10.5), text, negative, missing, and > INTEGER max; accepts 10 and INTEGER max (BR-016, AC-016)', async () => {
    const { app } = await buildTestApp();
    const { cookie } = await createSignedInStudent(app, 'cost-bva@example.com', 'RewardCost');

    // Rejected costs on POST
    const badPayloads: Array<Record<string, unknown>> = [
      { title: 'Too cheap', cost: 9 },
      { title: 'Zero', cost: 0 },
      { title: 'Negative', cost: -10 },
      { title: 'Decimal', cost: 10.5 },
      { title: 'Text cost', cost: '10' },
      { title: 'Missing cost' },
      { title: 'Null cost', cost: null },
      { title: 'Exceeds INTEGER', cost: PG_INTEGER_MAX + 1 },
    ];

    for (const payload of badPayloads) {
      const res = await request(app).post('/api/rewards').set('Cookie', cookie).send(payload);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
    }

    // Cost of 10 accepted
    const minCost = await request(app)
      .post('/api/rewards')
      .set('Cookie', cookie)
      .send({ title: 'Minimum cost reward', cost: 10 });
    expect(minCost.status).toBe(201);
    expect(minCost.body.cost).toBe(10);

    // High cost up to PostgreSQL INTEGER max accepted (no business maximum)
    const maxCost = await request(app)
      .post('/api/rewards')
      .set('Cookie', cookie)
      .send({ title: 'Very expensive reward', cost: PG_INTEGER_MAX });
    expect(maxCost.status).toBe(201);
    expect(maxCost.body.cost).toBe(PG_INTEGER_MAX);

    // Same invalid costs rejected on PATCH
    const rewardId: string = minCost.body.id;
    for (const badCost of [9, 0, -5, 10.5, '20', null, PG_INTEGER_MAX + 1]) {
      const res = await request(app)
        .patch(`/api/rewards/${rewardId}`)
        .set('Cookie', cookie)
        .send({ cost: badCost });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
    }
  });

  it('rejects unknown body fields and empty PATCH bodies (S2/S8 validation rules)', async () => {
    const { app } = await buildTestApp();
    const { cookie } = await createSignedInStudent(app, 'fields@example.com', 'FieldCheck');

    // Unknown fields on POST (e.g. taskId, redeemed, userId)
    for (const extra of [
      { title: 'Sneaky', cost: 10, taskId: '123' },
      { title: 'Sneaky', cost: 10, redeemed: true },
      { title: 'Sneaky', cost: 10, userId: '00000000-0000-0000-0000-000000000000' },
    ]) {
      const res = await request(app).post('/api/rewards').set('Cookie', cookie).send(extra);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
    }

    const created = await request(app)
      .post('/api/rewards')
      .set('Cookie', cookie)
      .send({ title: 'Valid reward', cost: 20 });
    expect(created.status).toBe(201);
    const rewardId: string = created.body.id;

    // Empty PATCH rejected
    const emptyPatch = await request(app)
      .patch(`/api/rewards/${rewardId}`)
      .set('Cookie', cookie)
      .send({});
    expect(emptyPatch.status).toBe(400);
    expect(emptyPatch.body.code).toBe('VALIDATION_ERROR');

    // Unknown field on PATCH rejected
    const extraPatch = await request(app)
      .patch(`/api/rewards/${rewardId}`)
      .set('Cookie', cookie)
      .send({ cost: 30, taskId: 'abc' });
    expect(extraPatch.status).toBe(400);
    expect(extraPatch.body.code).toBe('VALIDATION_ERROR');

    // Unknown field on DELETE rejected
    const extraDelete = await request(app)
      .delete(`/api/rewards/${rewardId}`)
      .set('Cookie', cookie)
      .send({ force: true });
    expect(extraDelete.status).toBe(400);
    expect(extraDelete.body.code).toBe('VALIDATION_ERROR');
  });

  it('saves and shows cost and title changes and allows deleting a Reward at any time (FR-013, BR-016, AC-016)', async () => {
    const { app } = await buildTestApp();
    const { cookie } = await createSignedInStudent(app, 'lifecycle@example.com', 'StoreOwner');

    const created = await request(app)
      .post('/api/rewards')
      .set('Cookie', cookie)
      .send({ title: 'Watch an episode', cost: 30 });
    expect(created.status).toBe(201);
    const rewardId: string = created.body.id;

    // Cost change is saved and shown (applies to later purchases in S9)
    const costUpdated = await request(app)
      .patch(`/api/rewards/${rewardId}`)
      .set('Cookie', cookie)
      .send({ cost: 50 });
    expect(costUpdated.status).toBe(200);
    expect(costUpdated.body).toMatchObject({
      id: rewardId,
      title: 'Watch an episode',
      cost: 50,
    });

    const listAfterCost = await request(app).get('/api/rewards').set('Cookie', cookie);
    expect(listAfterCost.status).toBe(200);
    expect(listAfterCost.body.rewards).toHaveLength(1);
    expect(listAfterCost.body.rewards[0]).toMatchObject({
      id: rewardId,
      title: 'Watch an episode',
      cost: 50,
    });

    // Title-only edit preserves updated cost
    const titleUpdated = await request(app)
      .patch(`/api/rewards/${rewardId}`)
      .set('Cookie', cookie)
      .send({ title: 'Movie night' });
    expect(titleUpdated.status).toBe(200);
    expect(titleUpdated.body).toMatchObject({
      id: rewardId,
      title: 'Movie night',
      cost: 50,
    });

    // Combined title and cost edit works
    const bothUpdated = await request(app)
      .patch(`/api/rewards/${rewardId}`)
      .set('Cookie', cookie)
      .send({ title: 'Pizza night', cost: 75 });
    expect(bothUpdated.status).toBe(200);
    expect(bothUpdated.body).toMatchObject({
      id: rewardId,
      title: 'Pizza night',
      cost: 75,
    });

    // Delete works at any time
    const deleted = await request(app)
      .delete(`/api/rewards/${rewardId}`)
      .set('Cookie', cookie)
      .send({});
    expect(deleted.status).toBe(204);

    // Reward is gone from the store
    const listAfterDelete = await request(app).get('/api/rewards').set('Cookie', cookie);
    expect(listAfterDelete.status).toBe(200);
    expect(listAfterDelete.body.rewards).toEqual([]);

    // Deleting again returns 404
    const deleteAgain = await request(app)
      .delete(`/api/rewards/${rewardId}`)
      .set('Cookie', cookie)
      .send({});
    expect(deleteAgain.status).toBe(404);
    expect(deleteAgain.body.code).toBe('REWARD_NOT_FOUND');
  });

  it('prevents one Student from reading, editing, or deleting another Student’s Reward (404 REWARD_NOT_FOUND)', async () => {
    const { app } = await buildTestApp();
    const studentA = await createSignedInStudent(app, 'alice-s8@example.com', 'AliceS8');
    const studentB = await createSignedInStudent(app, 'bob-s8@example.com', 'BobS8');

    const createdA = await request(app)
      .post('/api/rewards')
      .set('Cookie', studentA.cookie)
      .send({ title: 'Alice private reward', cost: 40 });
    expect(createdA.status).toBe(201);
    const rewardAId: string = createdA.body.id;

    // Student B cannot see Student A's reward
    const listB = await request(app).get('/api/rewards').set('Cookie', studentB.cookie);
    expect(listB.status).toBe(200);
    expect(listB.body.rewards).toEqual([]);

    // Student B cannot edit Student A's reward -> 404
    const editB = await request(app)
      .patch(`/api/rewards/${rewardAId}`)
      .set('Cookie', studentB.cookie)
      .send({ title: 'Hijacked', cost: 10 });
    expect(editB.status).toBe(404);
    expect(editB.body.code).toBe('REWARD_NOT_FOUND');

    // Student B cannot delete Student A's reward -> 404
    const deleteB = await request(app)
      .delete(`/api/rewards/${rewardAId}`)
      .set('Cookie', studentB.cookie)
      .send({});
    expect(deleteB.status).toBe(404);
    expect(deleteB.body.code).toBe('REWARD_NOT_FOUND');

    // Malformed (non-UUID) id returns 404 (never 500)
    const malformedPatch = await request(app)
      .patch('/api/rewards/not-a-uuid')
      .set('Cookie', studentA.cookie)
      .send({ cost: 20 });
    expect(malformedPatch.status).toBe(404);
    expect(malformedPatch.body.code).toBe('REWARD_NOT_FOUND');

    const malformedDelete = await request(app)
      .delete('/api/rewards/not-a-uuid')
      .set('Cookie', studentA.cookie)
      .send({});
    expect(malformedDelete.status).toBe(404);
    expect(malformedDelete.body.code).toBe('REWARD_NOT_FOUND');

    // Student A's reward remains untouched
    const listA = await request(app).get('/api/rewards').set('Cookie', studentA.cookie);
    expect(listA.status).toBe(200);
    expect(listA.body.rewards).toHaveLength(1);
    expect(listA.body.rewards[0]).toMatchObject({
      id: rewardAId,
      title: 'Alice private reward',
      cost: 40,
    });
  });

  it('verifies the rewards table has no Task column and no redeemed flag (FR-013, BR-016)', async () => {
    const cols = await pool.query<{ column_name: string }>(
      `SELECT column_name
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'rewards'
       ORDER BY column_name`,
    );
    const columnNames = cols.rows.map((r) => r.column_name);
    expect(columnNames).toEqual(['cost', 'created_at', 'id', 'title', 'user_id']);
    expect(columnNames.some((c) => /task/i.test(c))).toBe(false);
    expect(columnNames.some((c) => /redeem/i.test(c))).toBe(false);
  });
});
