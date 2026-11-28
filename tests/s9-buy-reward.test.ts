import crypto from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import request from 'supertest';
import {
  RewardPurchaseFlow,
  type BuyRewardFn,
} from '../client/src/rewardPurchaseFlow.js';
import { withTransaction } from '../src/data-access/tx.js';
import {
  PgEconomyService,
  type PointsChangedHandler,
} from '../src/economy/index.js';
import { createApp } from '../src/presentation/app.js';
import { ACCESS_TOKEN_COOKIE } from '../src/presentation/middleware/cookies.js';
import { createLocalJoseJwtVerifier } from '../src/presentation/middleware/jwt-verifier.js';
import { NoopReminderService } from '../src/reminder/index.js';
import { buildPurchaseKey, createRewardService } from '../src/reward/index.js';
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

async function assertLedgerReconciles(pool: Pool, userId: string): Promise<void> {
  const walletRes = await pool.query<{
    points_balance: number;
    reserved_points: number;
    total_points: number;
    coins_balance: number;
  }>(
    `SELECT points_balance, reserved_points, total_points, coins_balance
     FROM wallets
     WHERE user_id = $1`,
    [userId],
  );
  expect(walletRes.rows).toHaveLength(1);
  const wallet = walletRes.rows[0]!;

  const sumRes = await pool.query<{
    points_sum: number;
    reserved_sum: number;
    coins_sum: number;
  }>(
    `SELECT COALESCE(SUM(points_delta), 0)::int AS points_sum,
            COALESCE(SUM(reserved_delta), 0)::int AS reserved_sum,
            COALESCE(SUM(coins_delta), 0)::int AS coins_sum
     FROM economy_transactions
     WHERE user_id = $1`,
    [userId],
  );
  const sums = sumRes.rows[0]!;

  expect(wallet.points_balance).toBe(sums.points_sum);
  expect(wallet.reserved_points).toBe(sums.reserved_sum);
  expect(wallet.total_points).toBe(wallet.points_balance + wallet.reserved_points);
  expect(wallet.coins_balance).toBe(sums.coins_sum);
  expect(wallet.coins_balance).toBeGreaterThanOrEqual(0);
}

describe('S9 Buy a Reward API, Concurrency, and Key Checks (FR-008, BR-012, BR-016, AC-008, AC-016, ADR-001, ADR-002)', () => {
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
    clock = new FixedClock('2026-11-28T10:00:00.000Z'),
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
      economyService,
      rewardService,
      jwtVerifier,
    });

    return { app, clock, economyService, userService, rewardService };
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

  async function seedCoinsViaEconomy(
    economyService: PgEconomyService,
    userId: string,
    coins: number,
    points = 0,
  ): Promise<void> {
    const seedKey = `test-seed:${userId}:${crypto.randomUUID()}`;
    await withTransaction(pool, (tx) =>
      economyService.award(tx, {
        userId,
        key: seedKey,
        points,
        coins,
        refType: 'TEST_SEED',
        refId: seedKey,
      }),
    );
  }

  async function createRewardForStudent(
    app: ReturnType<typeof createApp>,
    cookie: string,
    title: string,
    cost: number,
  ): Promise<{ id: string; title: string; cost: number }> {
    const res = await request(app)
      .post('/api/rewards')
      .set('Cookie', cookie)
      .send({ title, cost });
    expect(res.status).toBe(201);
    return {
      id: res.body.id as string,
      title: res.body.title as string,
      cost: res.body.cost as number,
    };
  }

  it('deducts cost when Student has enough Coins, keeps the Reward in the store, writes one REDEEM ledger row, and leaves Points untouched (FR-008, BR-012, BR-016, AC-008, ADR-002)', async () => {
    const onPointsChanged = vi.fn<PointsChangedHandler>();
    const { app, economyService } = await buildRealApp(
      new FixedClock('2026-11-28T10:00:00.000Z'),
      onPointsChanged,
    );
    const { cookie, userId } = await createSignedInStudent(app, 'buyer@example.com', 'BuyerOne');

    await seedCoinsViaEconomy(economyService, userId, 80, 15);
    onPointsChanged.mockClear();

    const reward = await createRewardForStudent(app, cookie, 'Coffee break', 25);
    const requestId = crypto.randomUUID();

    const buyRes = await request(app)
      .post(`/api/rewards/${reward.id}/buy`)
      .set('Cookie', cookie)
      .send({ requestId });

    expect(buyRes.status).toBe(200);
    expect(buyRes.body).toEqual({
      status: 'PURCHASED',
      requestId,
    });
    expect(onPointsChanged).not.toHaveBeenCalled();

    // Wallet reflects Coins deducted (80 - 25 = 55) and Points unchanged (15)
    const walletRes = await request(app).get('/api/wallet').set('Cookie', cookie);
    expect(walletRes.status).toBe(200);
    expect(walletRes.body).toEqual({
      points: 15,
      stakedPoints: 0,
      totalPoints: 15,
      coins: 55,
    });

    // Reward stays in the Reward Store
    const listRes = await request(app).get('/api/rewards').set('Cookie', cookie);
    expect(listRes.status).toBe(200);
    expect(listRes.body.rewards).toHaveLength(1);
    expect(listRes.body.rewards[0]).toMatchObject({
      id: reward.id,
      title: 'Coffee break',
      cost: 25,
    });

    // Exactly one REDEEM ledger row with exact ADR-002 fields
    const redeemRows = await pool.query<{
      user_id: string;
      kind: string;
      points_delta: number;
      reserved_delta: number;
      coins_delta: number;
      award_key: string;
      ref_type: string;
      ref_id: string;
    }>(
      `SELECT user_id, kind, points_delta, reserved_delta, coins_delta, award_key, ref_type, ref_id
       FROM economy_transactions
       WHERE user_id = $1 AND kind = 'REDEEM'`,
      [userId],
    );
    expect(redeemRows.rows).toEqual([
      {
        user_id: userId,
        kind: 'REDEEM',
        points_delta: 0,
        reserved_delta: 0,
        coins_delta: -25,
        award_key: buildPurchaseKey(userId, requestId),
        ref_type: 'REWARD',
        ref_id: reward.id,
      },
    ]);

    await assertLedgerReconciles(pool, userId);
  });

  it('rejects too few Coins with 409 INSUFFICIENT_COINS, and passes BVA: 1 Coin less rejected, exact Coins succeeds (BR-012, AC-008)', async () => {
    const { app, economyService } = await buildRealApp();
    const { cookie, userId } = await createSignedInStudent(app, 'bva@example.com', 'BvaBuyer');
    const reward = await createRewardForStudent(app, cookie, 'Game time', 30);

    // 0 Coins -> 409, no ledger row, no balance change
    const atZero = await request(app)
      .post(`/api/rewards/${reward.id}/buy`)
      .set('Cookie', cookie)
      .send({ requestId: crypto.randomUUID() });
    expect(atZero.status).toBe(409);
    expect(atZero.body.code).toBe('INSUFFICIENT_COINS');

    // 29 Coins (1 Coin short of 30) -> 409, no REDEEM row, balance stays 29
    await seedCoinsViaEconomy(economyService, userId, 29);
    const oneShort = await request(app)
      .post(`/api/rewards/${reward.id}/buy`)
      .set('Cookie', cookie)
      .send({ requestId: crypto.randomUUID() });
    expect(oneShort.status).toBe(409);
    expect(oneShort.body.code).toBe('INSUFFICIENT_COINS');

    const walletShort = await request(app).get('/api/wallet').set('Cookie', cookie);
    expect(walletShort.body.coins).toBe(29);

    const redeemBefore = await pool.query(
      `SELECT id FROM economy_transactions WHERE user_id = $1 AND kind = 'REDEEM'`,
      [userId],
    );
    expect(redeemBefore.rows).toHaveLength(0);
    await assertLedgerReconciles(pool, userId);

    // +1 Coin (30 Coins = exact cost) -> 200, balance becomes 0, 1 REDEEM row
    await seedCoinsViaEconomy(economyService, userId, 1);
    const exactRequestId = crypto.randomUUID();
    const exactRes = await request(app)
      .post(`/api/rewards/${reward.id}/buy`)
      .set('Cookie', cookie)
      .send({ requestId: exactRequestId });
    expect(exactRes.status).toBe(200);
    expect(exactRes.body).toEqual({
      status: 'PURCHASED',
      requestId: exactRequestId,
    });

    const walletExact = await request(app).get('/api/wallet').set('Cookie', cookie);
    expect(walletExact.body.coins).toBe(0);

    const redeemAfter = await pool.query<{ coins_delta: number; award_key: string }>(
      `SELECT coins_delta, award_key
       FROM economy_transactions
       WHERE user_id = $1 AND kind = 'REDEEM'`,
      [userId],
    );
    expect(redeemAfter.rows).toEqual([
      { coins_delta: -30, award_key: buildPurchaseKey(userId, exactRequestId) },
    ]);

    await assertLedgerReconciles(pool, userId);
  });

  it('repeats with the same requestId charge once and return the same 200 success, including after Reward deletion and with uppercase UUID variant (AC-008, ADR-002 ASR 3)', async () => {
    const { app, economyService } = await buildRealApp();
    const { cookie, userId } = await createSignedInStudent(app, 'repeat-buy@example.com', 'RepeatBuyer');

    // Only enough Coins for 1 purchase (30 Coins for cost 25 -> 5 remaining)
    await seedCoinsViaEconomy(economyService, userId, 30);
    const reward = await createRewardForStudent(app, cookie, 'Ice cream', 25);
    const requestId = crypto.randomUUID().toLowerCase();

    const first = await request(app)
      .post(`/api/rewards/${reward.id}/buy`)
      .set('Cookie', cookie)
      .send({ requestId });
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ status: 'PURCHASED', requestId });

    // Immediate repeat with same requestId (even though remaining Coins 5 < 25) -> same 200, no extra charge
    const second = await request(app)
      .post(`/api/rewards/${reward.id}/buy`)
      .set('Cookie', cookie)
      .send({ requestId });
    expect(second.status).toBe(200);
    expect(second.body).toEqual({ status: 'PURCHASED', requestId });

    // Uppercase variant of the same UUID maps to the same purchase_key -> same 200, no extra charge
    const upperVariant = await request(app)
      .post(`/api/rewards/${reward.id}/buy`)
      .set('Cookie', cookie)
      .send({ requestId: requestId.toUpperCase() });
    expect(upperVariant.status).toBe(200);
    expect(upperVariant.body).toEqual({ status: 'PURCHASED', requestId });

    // Delete the Reward (proves ledger ref_id has no foreign key blocking deletion)
    const del = await request(app)
      .delete(`/api/rewards/${reward.id}`)
      .set('Cookie', cookie)
      .send({});
    expect(del.status).toBe(204);

    // Repeat with the same requestId AFTER the Reward was deleted -> same 200 success, no charge
    const afterDelete = await request(app)
      .post(`/api/rewards/${reward.id}/buy`)
      .set('Cookie', cookie)
      .send({ requestId });
    expect(afterDelete.status).toBe(200);
    expect(afterDelete.body).toEqual({ status: 'PURCHASED', requestId });

    // A NEW requestId for the deleted Reward returns 404
    const newAfterDelete = await request(app)
      .post(`/api/rewards/${reward.id}/buy`)
      .set('Cookie', cookie)
      .send({ requestId: crypto.randomUUID() });
    expect(newAfterDelete.status).toBe(404);
    expect(newAfterDelete.body.code).toBe('REWARD_NOT_FOUND');

    const walletRes = await request(app).get('/api/wallet').set('Cookie', cookie);
    expect(walletRes.body.coins).toBe(5);

    const redeemRows = await pool.query(
      `SELECT id FROM economy_transactions WHERE user_id = $1 AND kind = 'REDEEM'`,
      [userId],
    );
    expect(redeemRows.rows).toHaveLength(1);

    await assertLedgerReconciles(pool, userId);
  });

  it('charges once when two simultaneous requests arrive with the SAME requestId (AC-008, ADR-002)', async () => {
    const { app, economyService } = await buildRealApp();
    const { cookie, userId } = await createSignedInStudent(app, 'conc-same@example.com', 'ConcSame');

    // Only enough Coins for 1 purchase (30 Coins for cost 25)
    await seedCoinsViaEconomy(economyService, userId, 30);
    const reward = await createRewardForStudent(app, cookie, 'Snack break', 25);
    const sharedRequestId = crypto.randomUUID();

    const [resA, resB] = await Promise.all([
      request(app)
        .post(`/api/rewards/${reward.id}/buy`)
        .set('Cookie', cookie)
        .send({ requestId: sharedRequestId }),
      request(app)
        .post(`/api/rewards/${reward.id}/buy`)
        .set('Cookie', cookie)
        .send({ requestId: sharedRequestId }),
    ]);

    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    expect(resA.body).toEqual({ status: 'PURCHASED', requestId: sharedRequestId });
    expect(resB.body).toEqual({ status: 'PURCHASED', requestId: sharedRequestId });

    const walletRes = await request(app).get('/api/wallet').set('Cookie', cookie);
    expect(walletRes.body.coins).toBe(5);

    const redeemRows = await pool.query(
      `SELECT award_key, coins_delta FROM economy_transactions WHERE user_id = $1 AND kind = 'REDEEM'`,
      [userId],
    );
    expect(redeemRows.rows).toEqual([
      { award_key: buildPurchaseKey(userId, sharedRequestId), coins_delta: -25 },
    ]);

    await assertLedgerReconciles(pool, userId);
  });

  it('allows exactly one purchase when two simultaneous requests with DIFFERENT requestIds compete for Coins that cover only one (BR-012, ADR-002)', async () => {
    const { app, economyService } = await buildRealApp();
    const { cookie, userId } = await createSignedInStudent(app, 'conc-diff@example.com', 'ConcDiff');

    // 35 Coins can pay for only one 25-Coin purchase (not two = 50)
    await seedCoinsViaEconomy(economyService, userId, 35);
    const reward = await createRewardForStudent(app, cookie, 'Movie rental', 25);
    const reqA = crypto.randomUUID();
    const reqB = crypto.randomUUID();

    const [resA, resB] = await Promise.all([
      request(app)
        .post(`/api/rewards/${reward.id}/buy`)
        .set('Cookie', cookie)
        .send({ requestId: reqA }),
      request(app)
        .post(`/api/rewards/${reward.id}/buy`)
        .set('Cookie', cookie)
        .send({ requestId: reqB }),
    ]);

    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    const winner = resA.status === 200 ? resA : resB;
    const loser = resA.status === 409 ? resA : resB;
    expect(winner.body.status).toBe('PURCHASED');
    expect([reqA, reqB]).toContain(winner.body.requestId);
    expect(loser.body.code).toBe('INSUFFICIENT_COINS');

    const walletRes = await request(app).get('/api/wallet').set('Cookie', cookie);
    expect(walletRes.body.coins).toBe(10);

    const redeemRows = await pool.query<{ award_key: string; coins_delta: number }>(
      `SELECT award_key, coins_delta FROM economy_transactions WHERE user_id = $1 AND kind = 'REDEEM'`,
      [userId],
    );
    expect(redeemRows.rows).toEqual([
      {
        award_key: buildPurchaseKey(userId, winner.body.requestId as string),
        coins_delta: -25,
      },
    ]);

    await assertLedgerReconciles(pool, userId);
  });

  it('charges again on a deliberate second purchase with a new requestId, and uses the updated cost after a cost edit (BR-012, BR-016, AC-016)', async () => {
    const { app, clock, economyService } = await buildRealApp();
    const { cookie, userId } = await createSignedInStudent(app, 'multi-edit@example.com', 'MultiEdit');

    await seedCoinsViaEconomy(economyService, userId, 120);
    const reward = await createRewardForStudent(app, cookie, 'Episode', 20);

    // Purchase 1 at cost 20
    const req1 = crypto.randomUUID();
    const buy1 = await request(app)
      .post(`/api/rewards/${reward.id}/buy`)
      .set('Cookie', cookie)
      .send({ requestId: req1 });
    expect(buy1.status).toBe(200);
    expect(buy1.body).toEqual({ status: 'PURCHASED', requestId: req1 });

    // Deliberate Purchase 2 with new requestId at cost 20 -> charges again
    clock.advanceMinutes(1);
    const req2 = crypto.randomUUID();
    const buy2 = await request(app)
      .post(`/api/rewards/${reward.id}/buy`)
      .set('Cookie', cookie)
      .send({ requestId: req2 });
    expect(buy2.status).toBe(200);
    expect(buy2.body).toEqual({ status: 'PURCHASED', requestId: req2 });

    // Edit cost from 20 -> 45
    const editRes = await request(app)
      .patch(`/api/rewards/${reward.id}`)
      .set('Cookie', cookie)
      .send({ cost: 45 });
    expect(editRes.status).toBe(200);
    expect(editRes.body.cost).toBe(45);

    // Purchase 3 uses the new stored cost (45); earlier ledger rows stay at -20
    clock.advanceMinutes(1);
    const req3 = crypto.randomUUID();
    const buy3 = await request(app)
      .post(`/api/rewards/${reward.id}/buy`)
      .set('Cookie', cookie)
      .send({ requestId: req3 });
    expect(buy3.status).toBe(200);
    expect(buy3.body).toEqual({ status: 'PURCHASED', requestId: req3 });

    // Total spent = 20 + 20 + 45 = 85; remaining Coins = 35
    const walletRes = await request(app).get('/api/wallet').set('Cookie', cookie);
    expect(walletRes.body.coins).toBe(35);

    const redeemRows = await pool.query<{ award_key: string; coins_delta: number }>(
      `SELECT award_key, coins_delta
       FROM economy_transactions
       WHERE user_id = $1 AND kind = 'REDEEM'
       ORDER BY created_at ASC, id ASC`,
      [userId],
    );
    expect(redeemRows.rows).toEqual([
      { award_key: buildPurchaseKey(userId, req1), coins_delta: -20 },
      { award_key: buildPurchaseKey(userId, req2), coins_delta: -20 },
      { award_key: buildPurchaseKey(userId, req3), coins_delta: -45 },
    ]);

    // Reward still remains in the store after multiple purchases
    const listRes = await request(app).get('/api/rewards').set('Cookie', cookie);
    expect(listRes.body.rewards).toHaveLength(1);
    expect(listRes.body.rewards[0].cost).toBe(45);

    await assertLedgerReconciles(pool, userId);
  });

  it('returns 404 and charges nothing for another Student’s Reward id, an unknown UUID, or a malformed id (FR-008, BR-016, ADR-001)', async () => {
    const { app, economyService } = await buildRealApp();
    const alice = await createSignedInStudent(app, 'alice-s9@example.com', 'AliceS9');
    const bob = await createSignedInStudent(app, 'bob-s9@example.com', 'BobS9');

    await seedCoinsViaEconomy(economyService, alice.userId, 50);
    await seedCoinsViaEconomy(economyService, bob.userId, 100);

    const aliceReward = await createRewardForStudent(app, alice.cookie, 'Alice reward', 20);

    // Bob trying to buy Alice's Reward -> 404, no charge
    const buyOther = await request(app)
      .post(`/api/rewards/${aliceReward.id}/buy`)
      .set('Cookie', bob.cookie)
      .send({ requestId: crypto.randomUUID() });
    expect(buyOther.status).toBe(404);
    expect(buyOther.body.code).toBe('REWARD_NOT_FOUND');

    // Unknown UUID -> 404, no charge
    const buyUnknown = await request(app)
      .post(`/api/rewards/${crypto.randomUUID()}/buy`)
      .set('Cookie', bob.cookie)
      .send({ requestId: crypto.randomUUID() });
    expect(buyUnknown.status).toBe(404);
    expect(buyUnknown.body.code).toBe('REWARD_NOT_FOUND');

    // Malformed id -> 404, no charge
    const buyMalformed = await request(app)
      .post('/api/rewards/not-a-uuid/buy')
      .set('Cookie', bob.cookie)
      .send({ requestId: crypto.randomUUID() });
    expect(buyMalformed.status).toBe(404);
    expect(buyMalformed.body.code).toBe('REWARD_NOT_FOUND');

    const bobWallet = await request(app).get('/api/wallet').set('Cookie', bob.cookie);
    expect(bobWallet.body.coins).toBe(100);
    const aliceWallet = await request(app).get('/api/wallet').set('Cookie', alice.cookie);
    expect(aliceWallet.body.coins).toBe(50);

    const redeemRows = await pool.query(
      `SELECT id FROM economy_transactions WHERE kind = 'REDEEM'`,
    );
    expect(redeemRows.rows).toHaveLength(0);

    await assertLedgerReconciles(pool, alice.userId);
    await assertLedgerReconciles(pool, bob.userId);
  });

  it('rejects client-supplied cost, amount, extra fields, and invalid/missing requestId with 400 VALIDATION_ERROR and exposes no purchase history route (BR-012, BR-016, ADR-002)', async () => {
    const { app, economyService } = await buildRealApp();
    const { cookie, userId } = await createSignedInStudent(app, 'val-s9@example.com', 'ValS9');

    await seedCoinsViaEconomy(economyService, userId, 100);
    const reward = await createRewardForStudent(app, cookie, 'Strict reward', 20);
    const validUuid = crypto.randomUUID();

    const invalidPayloads: Array<Record<string, unknown>> = [
      { requestId: validUuid, cost: 1 },
      { requestId: validUuid, amount: 1 },
      { requestId: validUuid, coins: 1 },
      { requestId: validUuid, extraField: true },
      { requestId: validUuid, userId },
      {},
      { requestId: '' },
      { requestId: 'not-a-uuid' },
      { requestId: ` ${validUuid} ` },
      { requestId: 12345 },
      { requestId: null },
    ];

    for (const payload of invalidPayloads) {
      const res = await request(app)
        .post(`/api/rewards/${reward.id}/buy`)
        .set('Cookie', cookie)
        .send(payload);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
    }

    // No purchase history routes exist (BR-016)
    expect((await request(app).get('/api/rewards/history').set('Cookie', cookie)).status).toBe(404);
    expect((await request(app).get('/api/purchases').set('Cookie', cookie)).status).toBe(404);

    // No Coins were deducted
    const walletRes = await request(app).get('/api/wallet').set('Cookie', cookie);
    expect(walletRes.body.coins).toBe(100);
    await assertLedgerReconciles(pool, userId);
  });

  it('enforces 401 unauthenticated, 409 PROFILE_INCOMPLETE, 415 non-JSON, and verifies economy_transactions has no FK to rewards (ADR-002, ADR-005)', async () => {
    const { app } = await buildRealApp();
    const someRewardId = crypto.randomUUID();
    const reqId = crypto.randomUUID();

    // Unauthenticated -> 401
    const unauth = await request(app)
      .post(`/api/rewards/${someRewardId}/buy`)
      .send({ requestId: reqId });
    expect(unauth.status).toBe(401);
    expect(unauth.body.code).toBe('UNAUTHORIZED');

    // Incomplete profile -> 409 PROFILE_INCOMPLETE
    const signUp = await request(app)
      .post('/api/auth/sign-up')
      .send({ email: 'incomplete-s9@example.com', password: 'password123' });
    expect(signUp.status).toBe(201);
    const incompleteCookie = getAccessCookie(signUp);

    const incompleteRes = await request(app)
      .post(`/api/rewards/${someRewardId}/buy`)
      .set('Cookie', incompleteCookie)
      .send({ requestId: reqId });
    expect(incompleteRes.status).toBe(409);
    expect(incompleteRes.body.code).toBe('PROFILE_INCOMPLETE');

    // Non-JSON -> 415 UNSUPPORTED_MEDIA_TYPE
    const nonJson = await request(app)
      .post(`/api/rewards/${someRewardId}/buy`)
      .set('Cookie', incompleteCookie)
      .set('Content-Type', 'text/plain')
      .send(`requestId=${reqId}`);
    expect(nonJson.status).toBe(415);
    expect(nonJson.body.code).toBe('UNSUPPORTED_MEDIA_TYPE');

    // Verify no foreign key connects economy_transactions to rewards (ADR-002)
    const fkToRewards = await pool.query<{ constraint_name: string }>(
      `SELECT tc.constraint_name
       FROM information_schema.table_constraints tc
       JOIN information_schema.constraint_column_usage ccu
         ON ccu.constraint_name = tc.constraint_name
        AND ccu.table_schema = tc.table_schema
       WHERE tc.table_schema = 'public'
         AND tc.table_name = 'economy_transactions'
         AND tc.constraint_type = 'FOREIGN KEY'
         AND ccu.table_name = 'rewards'`,
    );
    expect(fkToRewards.rows).toEqual([]);
  });
});

describe('S9 Client-Level Buy Confirmation Flow (FR-008, AC-008, ADR-002)', () => {
  const sampleReward = { id: '11111111-1111-4111-8111-111111111111', title: 'Coffee', cost: 25 };

  it('cancelling the confirmation sends no request and clears confirmation state', () => {
    const buyFn = vi.fn<BuyRewardFn>();
    const flow = new RewardPurchaseFlow(buyFn);

    const opened = flow.open(sampleReward);
    expect(opened.reward).toEqual(sampleReward);
    expect(opened.inFlight).toBe(false);
    expect(opened.requestId).toBeNull();
    expect(buyFn).not.toHaveBeenCalled();

    const afterCancel = flow.cancel();
    expect(afterCancel).toBeNull();
    expect(flow.getState()).toBeNull();
    expect(buyFn).not.toHaveBeenCalled();
  });

  it('generates one requestId on Confirm, reuses the exact same requestId on retry of the same confirmation, maps INSUFFICIENT_COINS, and generates a new requestId on a new confirmation', async () => {
    const generatedIds = [
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    ];
    let nextIdx = 0;
    const uuidGen = vi.fn(() => generatedIds[nextIdx++]!);

    const buyFn = vi
      .fn<BuyRewardFn>()
      .mockRejectedValueOnce(Object.assign(new Error('Insufficient Coins'), { code: 'INSUFFICIENT_COINS' }))
      .mockResolvedValueOnce({ status: 'PURCHASED', requestId: generatedIds[0]! })
      .mockResolvedValueOnce({ status: 'PURCHASED', requestId: generatedIds[1]! });

    const flow = new RewardPurchaseFlow(buyFn, uuidGen);

    // First confirmation -> first attempt fails with INSUFFICIENT_COINS
    flow.open(sampleReward);
    const failed = await flow.confirm();
    expect(failed).toEqual({
      outcome: 'ERROR',
      message: 'Not enough Coins to buy this reward.',
      requestId: generatedIds[0],
    });
    expect(flow.getState()?.requestId).toBe(generatedIds[0]);
    expect(flow.getState()?.error).toBe('Not enough Coins to buy this reward.');

    // Retry on the SAME confirmation reuses the exact same requestId
    const retried = await flow.confirm();
    expect(retried).toEqual({
      outcome: 'PURCHASED',
      reward: sampleReward,
      requestId: generatedIds[0],
    });
    expect(flow.getState()).toBeNull();
    expect(uuidGen).toHaveBeenCalledTimes(1);
    expect(buyFn).toHaveBeenNthCalledWith(1, sampleReward.id, generatedIds[0]);
    expect(buyFn).toHaveBeenNthCalledWith(2, sampleReward.id, generatedIds[0]);

    // Deliberate second purchase opens a new confirmation -> generates a NEW requestId
    flow.open(sampleReward);
    const secondPurchase = await flow.confirm();
    expect(secondPurchase).toEqual({
      outcome: 'PURCHASED',
      reward: sampleReward,
      requestId: generatedIds[1],
    });
    expect(uuidGen).toHaveBeenCalledTimes(2);
    expect(buyFn).toHaveBeenNthCalledWith(3, sampleReward.id, generatedIds[1]);
  });

  it('ignores duplicate confirm clicks and cancel calls while a purchase request is in flight', async () => {
    let resolveBuy!: (val: { status: 'PURCHASED'; requestId: string }) => void;
    const buyFn = vi.fn<BuyRewardFn>(
      () =>
        new Promise((resolve) => {
          resolveBuy = resolve;
        }),
    );
    const fixedId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const flow = new RewardPurchaseFlow(buyFn, () => fixedId);

    flow.open(sampleReward);
    const firstPromise = flow.confirm();

    // While in flight: state reports inFlight = true, second confirm is ignored, cancel does not close
    expect(flow.getState()?.inFlight).toBe(true);
    const ignored = await flow.confirm();
    expect(ignored).toEqual({ outcome: 'IGNORED' });
    expect(flow.cancel()?.inFlight).toBe(true);
    expect(buyFn).toHaveBeenCalledTimes(1);

    resolveBuy({ status: 'PURCHASED', requestId: fixedId });
    const done = await firstPromise;
    expect(done).toEqual({
      outcome: 'PURCHASED',
      reward: sampleReward,
      requestId: fixedId,
    });
    expect(flow.getState()).toBeNull();
  });
});
