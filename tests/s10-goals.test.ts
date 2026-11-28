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
import { createRewardService } from '../src/reward/index.js';
import { FixedClock } from '../src/shared/clock.js';
import { DOMAIN_CONFIG } from '../src/shared/config.js';
import type { Tx } from '../src/shared/types.js';
import { createUserService, FakeAuthGateway } from '../src/user/index.js';
import {
  cleanTestTables,
  createTestPool,
  ensureTestMigrationsApplied,
} from './setup/test-db.js';

class SpyEconomyService implements EconomyService {
  awardCount = 0;
  spendCount = 0;

  constructor(private readonly inner: InMemoryEconomyService) {}

  award(tx: Tx, input: AwardInput): Promise<AppliedResult> {
    this.awardCount += 1;
    return this.inner.award(tx, input);
  }

  spendCoins(tx: Tx, input: SpendCoinsInput): Promise<AppliedResult> {
    this.spendCount += 1;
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

describe('S10 Long-Term Goals API and Key Checks (FR-014, AC-017, Glossary 4, ADR-001)', () => {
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
    const economyService = new SpyEconomyService(innerEconomy);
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

    return { app, clock, economyService, innerEconomy, rewardService };
  }

  async function createSignedInStudent(
    app: ReturnType<typeof createApp>,
    email: string,
    displayName: string,
    timezone = 'UTC',
  ): Promise<{ cookie: string; userId: string }> {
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

    return { cookie, userId: (setupRes.body as { id: string }).id };
  }

  it('saves a goal, lists own goals newest first, edits it, and deletes it at any time (FR-014, AC-017)', async () => {
    const { app } = await buildTestApp();
    const student = await createSignedInStudent(app, 'alice@example.com', 'AliceGoal');

    // Empty list initially
    const initialList = await request(app).get('/api/goals').set('Cookie', student.cookie);
    expect(initialList.status).toBe(200);
    expect(initialList.body).toEqual({ goals: [] });

    // Create first goal (with surrounding whitespace trimmed)
    const createFirst = await request(app)
      .post('/api/goals')
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({ text: '  I will get an A+ this semester  ' });
    expect(createFirst.status).toBe(201);
    expect(Object.keys(createFirst.body as object).sort()).toEqual(['createdAt', 'id', 'text']);
    expect(createFirst.body.text).toBe('I will get an A+ this semester');
    const firstId = createFirst.body.id as string;

    // Create second goal slightly later so created_at is strictly newer
    await pool.query(
      `UPDATE long_term_goals SET created_at = created_at - interval '10 seconds' WHERE id = $1`,
      [firstId],
    );

    const createSecond = await request(app)
      .post('/api/goals')
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({ text: 'Finish all algorithms chapters before finals' });
    expect(createSecond.status).toBe(201);
    const secondId = createSecond.body.id as string;

    // Listed newest first
    const listAfterCreate = await request(app).get('/api/goals').set('Cookie', student.cookie);
    expect(listAfterCreate.status).toBe(200);
    expect(listAfterCreate.body.goals).toHaveLength(2);
    expect(listAfterCreate.body.goals[0].id).toBe(secondId);
    expect(listAfterCreate.body.goals[0].text).toBe('Finish all algorithms chapters before finals');
    expect(listAfterCreate.body.goals[1].id).toBe(firstId);
    expect(listAfterCreate.body.goals[1].text).toBe('I will get an A+ this semester');

    // Edit goal at any time
    const updated = await request(app)
      .patch(`/api/goals/${firstId}`)
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({ text: '  Maintain a 3.9+ GPA this semester  ' });
    expect(updated.status).toBe(200);
    expect(updated.body.id).toBe(firstId);
    expect(updated.body.text).toBe('Maintain a 3.9+ GPA this semester');

    const listAfterEdit = await request(app).get('/api/goals').set('Cookie', student.cookie);
    expect(listAfterEdit.status).toBe(200);
    expect(listAfterEdit.body.goals.find((g: { id: string }) => g.id === firstId)?.text).toBe(
      'Maintain a 3.9+ GPA this semester',
    );

    // Delete goal at any time
    const deleted = await request(app)
      .delete(`/api/goals/${firstId}`)
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({});
    expect(deleted.status).toBe(204);

    // Deleted goal no longer in list and deleting again returns 404
    const listAfterDelete = await request(app).get('/api/goals').set('Cookie', student.cookie);
    expect(listAfterDelete.status).toBe(200);
    expect(listAfterDelete.body.goals).toHaveLength(1);
    expect(listAfterDelete.body.goals[0].id).toBe(secondId);

    const deleteAgain = await request(app)
      .delete(`/api/goals/${firstId}`)
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({});
    expect(deleteAgain.status).toBe(404);
    expect(deleteAgain.body.code).toBe('GOAL_NOT_FOUND');
  });

  it('changes no Points or Coins and writes no economy_transactions row on save, edit, or delete (AC-017)', async () => {
    const { app, economyService } = await buildTestApp();
    const student = await createSignedInStudent(app, 'bob@example.com', 'BobEconomy');

    // Seed a real PostgreSQL wallet row so we can assert both DB balances and ledger rows directly
    await pool.query(
      `INSERT INTO wallets (user_id, points_balance, reserved_points, coins_balance, last_reset_month)
       VALUES ($1, 25, 10, 120, '2026-11-01')`,
      [student.userId],
    );

    async function readWalletAndLedger() {
      const wallet = await pool.query<{
        points_balance: number;
        reserved_points: number;
        coins_balance: number;
        total_points: number;
      }>(
        `SELECT points_balance, reserved_points, coins_balance, total_points
         FROM wallets
         WHERE user_id = $1`,
        [student.userId],
      );
      const ledger = await pool.query<{ count: string }>(
        `SELECT COUNT(*) AS count FROM economy_transactions`,
      );
      return {
        wallet: wallet.rows[0],
        ledgerCount: Number(ledger.rows[0]?.count ?? 0),
      };
    }

    const before = await readWalletAndLedger();
    expect(before).toEqual({
      wallet: {
        points_balance: 25,
        reserved_points: 10,
        coins_balance: 120,
        total_points: 35,
      },
      ledgerCount: 0,
    });

    // Save goal
    const created = await request(app)
      .post('/api/goals')
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({ text: 'Read one research paper every week' });
    expect(created.status).toBe(201);
    expect(await readWalletAndLedger()).toEqual(before);

    // Edit goal
    const edited = await request(app)
      .patch(`/api/goals/${created.body.id as string}`)
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({ text: 'Read two research papers every week' });
    expect(edited.status).toBe(200);
    expect(await readWalletAndLedger()).toEqual(before);

    // Delete goal
    const removed = await request(app)
      .delete(`/api/goals/${created.body.id as string}`)
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({});
    expect(removed.status).toBe(204);
    expect(await readWalletAndLedger()).toEqual(before);

    // Also confirm zero EconomyService award/spend calls occurred
    expect(economyService.awardCount).toBe(0);
    expect(economyService.spendCount).toBe(0);
  });

  it('rejects empty/whitespace text, accepts 1 and 500 chars, rejects 501 chars, and rejects unknown body fields', async () => {
    const { app } = await buildTestApp();
    const student = await createSignedInStudent(app, 'carol@example.com', 'CarolBounds');

    expect(DOMAIN_CONFIG.GOAL_TEXT_MIN_LENGTH).toBe(1);
    expect(DOMAIN_CONFIG.GOAL_TEXT_MAX_LENGTH).toBe(500);

    // Empty and whitespace-only rejected on POST
    for (const invalidText of ['', '   ', '\t\n  ']) {
      const res = await request(app)
        .post('/api/goals')
        .set('Cookie', student.cookie)
        .set('Content-Type', 'application/json')
        .send({ text: invalidText });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
    }

    // 1-character goal accepted
    const oneChar = await request(app)
      .post('/api/goals')
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({ text: 'A' });
    expect(oneChar.status).toBe(201);
    expect(oneChar.body.text).toBe('A');

    // 500-character goal accepted (also with outer whitespace trimming to 500)
    const exact500 = 'x'.repeat(500);
    const maxValid = await request(app)
      .post('/api/goals')
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({ text: `  ${exact500}  ` });
    expect(maxValid.status).toBe(201);
    expect(maxValid.body.text).toBe(exact500);
    const goalId = maxValid.body.id as string;

    // 501-character goal rejected on POST
    const over500Post = await request(app)
      .post('/api/goals')
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({ text: 'y'.repeat(501) });
    expect(over500Post.status).toBe(400);
    expect(over500Post.body.code).toBe('VALIDATION_ERROR');

    // Same validation on PATCH: empty, whitespace, 501 rejected; 500 accepted
    for (const invalidText of ['', '   ', 'z'.repeat(501)]) {
      const res = await request(app)
        .patch(`/api/goals/${goalId}`)
        .set('Cookie', student.cookie)
        .set('Content-Type', 'application/json')
        .send({ text: invalidText });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
    }

    const patch500 = await request(app)
      .patch(`/api/goals/${goalId}`)
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({ text: 'w'.repeat(500) });
    expect(patch500.status).toBe(200);
    expect(patch500.body.text).toBe('w'.repeat(500));

    // Non-string text rejected
    const nonString = await request(app)
      .post('/api/goals')
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({ text: 12345 });
    expect(nonString.status).toBe(400);
    expect(nonString.body.code).toBe('VALIDATION_ERROR');

    // Unknown fields rejected on POST, PATCH, and DELETE
    const unknownPost = await request(app)
      .post('/api/goals')
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({ text: 'Graduate with honours', isCompleted: true });
    expect(unknownPost.status).toBe(400);
    expect(unknownPost.body.code).toBe('VALIDATION_ERROR');

    const unknownPatch = await request(app)
      .patch(`/api/goals/${goalId}`)
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({ text: 'Updated goal', coins: 50 });
    expect(unknownPatch.status).toBe(400);
    expect(unknownPatch.body.code).toBe('VALIDATION_ERROR');

    const unknownDelete = await request(app)
      .delete(`/api/goals/${goalId}`)
      .set('Cookie', student.cookie)
      .set('Content-Type', 'application/json')
      .send({ confirm: true });
    expect(unknownDelete.status).toBe(400);
    expect(unknownDelete.body.code).toBe('VALIDATION_ERROR');
  });

  it('isolates goals per Student: another Student cannot read, edit, or delete someone else’s goal (404)', async () => {
    const { app } = await buildTestApp();
    const alice = await createSignedInStudent(app, 'alice-iso@example.com', 'AliceIso');
    const bob = await createSignedInStudent(app, 'bob-iso@example.com', 'BobIso');

    const aliceGoal = await request(app)
      .post('/api/goals')
      .set('Cookie', alice.cookie)
      .set('Content-Type', 'application/json')
      .send({ text: 'Alice private semester goal' });
    expect(aliceGoal.status).toBe(201);
    const aliceGoalId = aliceGoal.body.id as string;

    // Bob's GET /api/goals never includes Alice's goal
    const bobList = await request(app).get('/api/goals').set('Cookie', bob.cookie);
    expect(bobList.status).toBe(200);
    expect(bobList.body).toEqual({ goals: [] });

    // Bob cannot PATCH Alice's goal -> 404
    const bobPatch = await request(app)
      .patch(`/api/goals/${aliceGoalId}`)
      .set('Cookie', bob.cookie)
      .set('Content-Type', 'application/json')
      .send({ text: 'Hijacked goal' });
    expect(bobPatch.status).toBe(404);
    expect(bobPatch.body.code).toBe('GOAL_NOT_FOUND');

    // Bob cannot DELETE Alice's goal -> 404
    const bobDelete = await request(app)
      .delete(`/api/goals/${aliceGoalId}`)
      .set('Cookie', bob.cookie)
      .set('Content-Type', 'application/json')
      .send({});
    expect(bobDelete.status).toBe(404);
    expect(bobDelete.body.code).toBe('GOAL_NOT_FOUND');

    // Non-UUID and unknown UUID also return 404
    const badUuidPatch = await request(app)
      .patch('/api/goals/not-a-uuid')
      .set('Cookie', bob.cookie)
      .set('Content-Type', 'application/json')
      .send({ text: 'Valid text' });
    expect(badUuidPatch.status).toBe(404);
    expect(badUuidPatch.body.code).toBe('GOAL_NOT_FOUND');

    const badUuidDelete = await request(app)
      .delete('/api/goals/not-a-uuid')
      .set('Cookie', bob.cookie)
      .set('Content-Type', 'application/json')
      .send({});
    expect(badUuidDelete.status).toBe(404);
    expect(badUuidDelete.body.code).toBe('GOAL_NOT_FOUND');

    // Alice's goal is completely untouched
    const aliceList = await request(app).get('/api/goals').set('Cookie', alice.cookie);
    expect(aliceList.status).toBe(200);
    expect(aliceList.body.goals).toHaveLength(1);
    expect(aliceList.body.goals[0].text).toBe('Alice private semester goal');
  });

  it('enforces S1 authentication, profile setup completeness (409), and JSON-only (415) on /api/goals', async () => {
    const { app } = await buildTestApp();

    // Unauthenticated requests blocked with 401
    expect((await request(app).get('/api/goals')).status).toBe(401);
    expect(
      (
        await request(app)
          .post('/api/goals')
          .set('Content-Type', 'application/json')
          .send({ text: 'No auth' })
      ).status,
    ).toBe(401);

    // Incomplete profile returns 409 PROFILE_INCOMPLETE
    const signUpRes = await request(app)
      .post('/api/auth/sign-up')
      .set('Content-Type', 'application/json')
      .send({ email: 'incomplete@example.com', password: 'Password123!' });
    const incompleteCookie = getAccessCookie(signUpRes);

    const incompleteGet = await request(app).get('/api/goals').set('Cookie', incompleteCookie);
    expect(incompleteGet.status).toBe(409);
    expect(incompleteGet.body.code).toBe('PROFILE_INCOMPLETE');

    const incompletePost = await request(app)
      .post('/api/goals')
      .set('Cookie', incompleteCookie)
      .set('Content-Type', 'application/json')
      .send({ text: 'Before setup' });
    expect(incompletePost.status).toBe(409);
    expect(incompletePost.body.code).toBe('PROFILE_INCOMPLETE');

    // Complete setup, then verify non-JSON state-changing requests return 415
    await request(app)
      .post('/api/profile/setup')
      .set('Cookie', incompleteCookie)
      .set('Content-Type', 'application/json')
      .send({ displayName: 'JsonCheck', timezone: 'UTC' });

    const nonJsonPost = await request(app)
      .post('/api/goals')
      .set('Cookie', incompleteCookie)
      .set('Content-Type', 'text/plain')
      .send('plain text');
    expect(nonJsonPost.status).toBe(415);
    expect(nonJsonPost.body.code).toBe('UNSUPPORTED_MEDIA_TYPE');

    const nonJsonDelete = await request(app)
      .delete('/api/goals/00000000-0000-0000-0000-000000000000')
      .set('Cookie', incompleteCookie);
    expect(nonJsonDelete.status).toBe(415);
    expect(nonJsonDelete.body.code).toBe('UNSUPPORTED_MEDIA_TYPE');
  });

  it('verifies long_term_goals schema has no completion, Points, or Coins column (Glossary 4, ADR-001)', async () => {
    const cols = await pool.query<{ column_name: string }>(
      `SELECT column_name
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'long_term_goals'
       ORDER BY column_name`,
    );
    const names = cols.rows.map((r) => r.column_name);
    expect(names).toEqual(['created_at', 'id', 'text', 'user_id']);
    for (const forbidden of [
      'is_completed',
      'completed',
      'completed_at',
      'status',
      'points',
      'coins',
      'task_id',
      'reward_id',
    ]) {
      expect(names).not.toContain(forbidden);
    }
  });
});
