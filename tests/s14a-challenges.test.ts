import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import request from 'supertest';
import {
  createChallengeService,
  deriveDisplayState,
  startOfNextUtcMonth,
  validateChallengeDeadline,
  validateChallengeWager,
} from '../src/challenge/index.js';
import {
  InMemoryEconomyService,
  type ChallengeEscrowInput,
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

// ── Pure unit tests (no database) ───────────────────────────────────────────

describe('S14a Challenge pure time, wager, and displayState helpers (BR-007, BR-008)', () => {
  it('startOfNextUtcMonth computes UTC month boundaries including December to January', () => {
    expect(startOfNextUtcMonth(new Date('2026-11-15T12:00:00.000Z')).toISOString()).toBe(
      '2026-12-01T00:00:00.000Z',
    );
    expect(startOfNextUtcMonth(new Date('2026-12-31T23:59:59.999Z')).toISOString()).toBe(
      '2027-01-01T00:00:00.000Z',
    );
    expect(startOfNextUtcMonth(new Date('2024-02-29T00:00:00.000Z')).toISOString()).toBe(
      '2024-03-01T00:00:00.000Z',
    );
  });

  it('validateChallengeWager enforces 1..2147483647 whole numbers', () => {
    expect(validateChallengeWager(1)).toBe(1);
    expect(validateChallengeWager(2_147_483_647)).toBe(2_147_483_647);

    for (const bad of [0, -1, 1.5, 2_147_483_648, '5', null, undefined, Number.NaN, Infinity]) {
      expect(() => validateChallengeWager(bad)).toThrow(ValidationError);
    }
  });

  it('validateChallengeDeadline enforces UTC month window and explicit offset', () => {
    const now = new Date('2026-11-30T23:30:00.000Z'); // Asia/Karachi is already Dec 1, UTC is still Nov 30

    expect(validateChallengeDeadline('2026-11-30T23:30:01.000Z', now).toISOString()).toBe(
      '2026-11-30T23:30:01.000Z',
    );
    expect(validateChallengeDeadline('2026-11-30T23:59:59.999Z', now).toISOString()).toBe(
      '2026-11-30T23:59:59.999Z',
    );
    // Offset ISO string converted to UTC
    expect(validateChallengeDeadline('2026-12-01T04:50:00+05:00', now).toISOString()).toBe(
      '2026-11-30T23:50:00.000Z',
    );

    // Rejected: equal to now, past, first instant of next UTC month, offset-less, unparsable
    for (const bad of [
      '2026-11-30T23:30:00.000Z',
      '2026-11-30T23:00:00.000Z',
      '2026-12-01T00:00:00.000Z',
      '2026-11-30T23:45:00',
      'not-a-date',
      123,
    ]) {
      expect(() => validateChallengeDeadline(bad, now)).toThrow(ValidationError);
    }
  });

  it('deriveDisplayState shows EXPIRED for past-deadline PENDING without mutating stored state', () => {
    const deadline = new Date('2026-11-29T12:00:00.000Z');
    expect(deriveDisplayState('PENDING', deadline, new Date('2026-11-29T11:59:59.999Z'))).toBe(
      'PENDING',
    );
    expect(deriveDisplayState('PENDING', deadline, new Date('2026-11-29T12:00:00.000Z'))).toBe(
      'EXPIRED',
    );
    expect(deriveDisplayState('ACCEPTED', deadline, new Date('2026-11-29T13:00:00.000Z'))).toBe(
      'ACCEPTED',
    );
  });
});

// ── API, Concurrency, and Database Integration Tests ────────────────────────

describe('S14a Challenges API, Lookup, Escrow & Concurrency (FR-010, BR-007..010, BR-018, AC-010, AC-020)', () => {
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

  async function buildTestApp(clock = new FixedClock('2026-11-29T10:00:00.000Z')) {
    const authGateway = await FakeAuthGateway.create({ clock });
    const innerEconomy = new InMemoryEconomyService(clock);
    const escrowCalls: ChallengeEscrowInput[] = [];

    const spyEconomy: EconomyService = {
      award: innerEconomy.award.bind(innerEconomy),
      spendCoins: innerEconomy.spendCoins.bind(innerEconomy),
      isProcessed: innerEconomy.isProcessed.bind(innerEconomy),
      async escrow(tx: Tx, challenge: ChallengeEscrowInput) {
        escrowCalls.push(challenge);
        return innerEconomy.escrow(tx, challenge);
      },
      settleEscrow: innerEconomy.settleEscrow.bind(innerEconomy),
      earnedPoints: innerEconomy.earnedPoints.bind(innerEconomy),
      resetDue: innerEconomy.resetDue.bind(innerEconomy),
      createWallet: innerEconomy.createWallet.bind(innerEconomy),
      getBalances: innerEconomy.getBalances.bind(innerEconomy),
      getLeaderboard: innerEconomy.getLeaderboard.bind(innerEconomy),
    };

    const reminderService = new NoopReminderService();
    const challengeService = createChallengeService({ pool, economyService: spyEconomy, clock });
    const userService = createUserService({
      pool,
      economyService: spyEconomy,
      reminderService,
      challengeService,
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
      challengeService,
      jwtVerifier,
    });

    return { app, clock, innerEconomy, escrowCalls, challengeService, userService };
  }

  async function createStudent(
    app: ReturnType<typeof createApp>,
    email: string,
    displayName: string,
    timezone = 'UTC',
  ): Promise<{ cookie: string; userId: string; displayName: string }> {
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

    return { cookie, userId: setupRes.body.id as string, displayName };
  }

  async function creditPoints(
    economy: InMemoryEconomyService,
    userId: string,
    points: number,
    key: string,
  ): Promise<void> {
    const callbacks: Array<() => void> = [];
    const stubTx = {
      afterCommit(fn: () => void) {
        callbacks.push(fn);
      },
    } as unknown as Tx;
    await economy.award(stubTx, { userId, key, points, coins: 0 });
    for (const cb of callbacks) {
      cb();
    }
  }

  // ── Send (1-7) ────────────────────────────────────────────────────────────

  it('1 & 2. sends a PENDING challenge with zero Economy calls and validates wager BVA', async () => {
    const { app, escrowCalls } = await buildTestApp();
    const alice = await createStudent(app, 'alice@example.com', 'Alice');
    const bob = await createStudent(app, 'bob@example.com', 'Bob');
    const deadline = '2026-11-30T12:00:00.000Z';

    // Invalid wagers
    for (const badWager of [0, -1, 1.5, 2_147_483_648, '5', null]) {
      const res = await request(app)
        .post('/api/challenges')
        .set('Cookie', alice.cookie)
        .send({ recipientId: bob.userId, wager: badWager, deadline });
      expect(res.status).toBe(400);
    }

    // Valid wager = 1
    const res = await request(app)
      .post('/api/challenges')
      .set('Cookie', alice.cookie)
      .send({ recipientId: bob.userId, wager: 1, deadline });
    expect(res.status).toBe(201);
    expect(res.body.state).toBe('PENDING');
    expect(res.body.wager).toBe(1);
    expect(escrowCalls).toEqual([]);
  });

  it('3. rejects self-challenge at service and DB CHECK level', async () => {
    const { app } = await buildTestApp();
    const alice = await createStudent(app, 'self@example.com', 'SelfUser');

    const res = await request(app)
      .post('/api/challenges')
      .set('Cookie', alice.cookie)
      .send({ recipientId: alice.userId, wager: 10, deadline: '2026-11-30T12:00:00.000Z' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('CANNOT_CHALLENGE_SELF');

    await expect(
      pool.query(
        `INSERT INTO challenges (sender_id, recipient_id, wager, deadline, state, created_at)
         VALUES ($1, $1, 10, '2026-11-30T12:00:00Z', 'PENDING', '2026-11-29T10:00:00Z')`,
        [alice.userId],
      ),
    ).rejects.toThrow();
  });

  it('4. enforces one open challenge per pair (both directions and under simultaneous requests)', async () => {
    const { app } = await buildTestApp();
    const alice = await createStudent(app, 'p1@example.com', 'PairOne');
    const bob = await createStudent(app, 'p2@example.com', 'PairTwo');
    const deadline = '2026-11-30T12:00:00.000Z';

    // Concurrent A->B and B->A: exactly one succeeds
    const [r1, r2] = await Promise.all([
      request(app)
        .post('/api/challenges')
        .set('Cookie', alice.cookie)
        .send({ recipientId: bob.userId, wager: 10, deadline }),
      request(app)
        .post('/api/challenges')
        .set('Cookie', bob.cookie)
        .send({ recipientId: alice.userId, wager: 10, deadline }),
    ]);

    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([201, 409]);
  });

  it('5, 6 & 7. enforces UTC month deadline for Asia/Karachi, lazily expires stale PENDING at send, and returns STUDENT_NOT_FOUND', async () => {
    const clock = new FixedClock('2026-11-30T23:30:00.000Z');
    const { app } = await buildTestApp(clock);
    const alice = await createStudent(app, 'karachi@example.com', 'KarachiUser', 'Asia/Karachi');
    const bob = await createStudent(app, 'bob2@example.com', 'BobTwo', 'UTC');

    // Asia/Karachi is already Dec 1 locally, but UTC is still Nov 30 -> Dec 1 00:00Z is rejected
    const badDeadline = await request(app)
      .post('/api/challenges')
      .set('Cookie', alice.cookie)
      .send({ recipientId: bob.userId, wager: 10, deadline: '2026-12-01T00:00:00.000Z' });
    expect(badDeadline.status).toBe(400);

    // Valid send before UTC midnight
    const first = await request(app)
      .post('/api/challenges')
      .set('Cookie', alice.cookie)
      .send({ recipientId: bob.userId, wager: 10, deadline: '2026-11-30T23:40:00.000Z' });
    expect(first.status).toBe(201);

    // Advance past first deadline (still before next UTC month) -> stale PENDING lazily expires on new send
    clock.set('2026-11-30T23:45:00.000Z');
    const second = await request(app)
      .post('/api/challenges')
      .set('Cookie', alice.cookie)
      .send({ recipientId: bob.userId, wager: 20, deadline: '2026-11-30T23:55:00.000Z' });
    expect(second.status).toBe(201);

    // Unknown recipient UUID
    const unknown = await request(app)
      .post('/api/challenges')
      .set('Cookie', alice.cookie)
      .send({
        recipientId: '00000000-0000-4000-8000-000000000099',
        wager: 10,
        deadline: '2026-11-30T23:55:00.000Z',
      });
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe('STUDENT_NOT_FOUND');
  });

  // ── Lookup (8) ────────────────────────────────────────────────────────────

  it('8. student lookup is exact case-insensitive, excludes partial/deleted/incomplete, and display-names validates ids', async () => {
    const { app } = await buildTestApp();
    const alice = await createStudent(app, 'lk1@example.com', 'LookupAlice');
    const bob = await createStudent(app, 'lk2@example.com', 'LookupBob');

    // Incomplete user
    await request(app).post('/api/auth/sign-up').send({ email: 'inc@example.com', password: 'password123' });

    // Deleted user
    const delUser = await createStudent(app, 'del@example.com', 'DeletedUser');
    await pool.query(`UPDATE user_profiles SET display_name = NULL, deleted_at = now() WHERE id = $1`, [
      delUser.userId,
    ]);

    const unauth = await request(app).get('/api/students/lookup?displayName=LookupBob');
    expect(unauth.status).toBe(401);

    const exact = await request(app)
      .get('/api/students/lookup?displayName=%20lookupbob%20')
      .set('Cookie', alice.cookie);
    expect(exact.status).toBe(200);
    expect(exact.body).toEqual({ studentId: bob.userId, displayName: 'LookupBob' });

    const partial = await request(app)
      .get('/api/students/lookup?displayName=Lookup')
      .set('Cookie', alice.cookie);
    expect(partial.status).toBe(404);

    const deletedLookup = await request(app)
      .get('/api/students/lookup?displayName=DeletedUser')
      .set('Cookie', alice.cookie);
    expect(deletedLookup.status).toBe(404);

    const namesRes = await request(app)
      .get(`/api/students/display-names?ids=${bob.userId},${delUser.userId}`)
      .set('Cookie', alice.cookie);
    expect(namesRes.status).toBe(200);
    expect(namesRes.body).toEqual({ names: { [bob.userId]: 'LookupBob' } });

    const badIdRes = await request(app)
      .get('/api/students/display-names?ids=not-a-uuid')
      .set('Cookie', alice.cookie);
    expect(badIdRes.status).toBe(400);

    const tooManyIds = Array.from({ length: DOMAIN_CONFIG.STUDENT_DISPLAY_NAMES_MAX_IDS + 1 }, () => bob.userId).join(',');
    const tooManyRes = await request(app)
      .get(`/api/students/display-names?ids=${tooManyIds}`)
      .set('Cookie', alice.cookie);
    expect(tooManyRes.status).toBe(400);
  });

  // ── Reject, Cancel & Accept (9-16) ────────────────────────────────────────

  it('9. enforces recipient-only reject, sender-only cancel, third-party 404, and re-opening pair', async () => {
    const { app } = await buildTestApp();
    const alice = await createStudent(app, 'rc1@example.com', 'SenderOne');
    const bob = await createStudent(app, 'rc2@example.com', 'RecipOne');
    const carol = await createStudent(app, 'rc3@example.com', 'ThirdOne');
    const deadline = '2026-11-30T12:00:00.000Z';

    const sent = await request(app)
      .post('/api/challenges')
      .set('Cookie', alice.cookie)
      .send({ recipientId: bob.userId, wager: 15, deadline });
    const cid = sent.body.id as string;

    // Sender cannot reject; third party gets 404; recipient cannot cancel
    expect((await request(app).post(`/api/challenges/${cid}/reject`).set('Cookie', alice.cookie).send({})).status).toBe(404);
    expect((await request(app).post(`/api/challenges/${cid}/reject`).set('Cookie', carol.cookie).send({})).status).toBe(404);
    expect((await request(app).post(`/api/challenges/${cid}/cancel`).set('Cookie', bob.cookie).send({})).status).toBe(404);

    // Recipient rejects -> repeat gives 409 CHALLENGE_STATE_INVALID
    const rej = await request(app).post(`/api/challenges/${cid}/reject`).set('Cookie', bob.cookie).send({});
    expect(rej.status).toBe(200);
    expect(rej.body.state).toBe('REJECTED');

    const repeat = await request(app).post(`/api/challenges/${cid}/reject`).set('Cookie', bob.cookie).send({});
    expect(repeat.status).toBe(409);
    expect(repeat.body.code).toBe('CHALLENGE_STATE_INVALID');

    // Pair is free again -> send & sender cancels
    const sent2 = await request(app)
      .post('/api/challenges')
      .set('Cookie', alice.cookie)
      .send({ recipientId: bob.userId, wager: 15, deadline });
    expect(sent2.status).toBe(201);
    const can = await request(app).post(`/api/challenges/${sent2.body.id}/cancel`).set('Cookie', alice.cookie).send({});
    expect(can.status).toBe(200);
    expect(can.body.state).toBe('CANCELLED');
  });

  it('10, 11, 13, 14 & 16. accept escrows once with DB row values, handles insufficient points generically, and serialises concurrent accepts', async () => {
    const clock = new FixedClock('2026-11-29T10:00:00.000Z');
    const { app, innerEconomy, escrowCalls } = await buildTestApp(clock);
    const alice = await createStudent(app, 'ac1@example.com', 'AcceptA');
    const bob = await createStudent(app, 'ac2@example.com', 'AcceptB');
    const deadline = '2026-11-30T12:00:00.000Z';

    const sent = await request(app)
      .post('/api/challenges')
      .set('Cookie', alice.cookie)
      .send({ recipientId: bob.userId, wager: 50, deadline });
    const cid = sent.body.id as string;

    // Sender cannot accept
    expect((await request(app).post(`/api/challenges/${cid}/accept`).set('Cookie', alice.cookie).send({})).status).toBe(404);

    // Insufficient points -> 409 INSUFFICIENT_POINTS with generic message
    await creditPoints(innerEconomy, alice.userId, 50, 'seed-a');
    await creditPoints(innerEconomy, bob.userId, 40, 'seed-b'); // short by 10
    const lowRes = await request(app).post(`/api/challenges/${cid}/accept`).set('Cookie', bob.cookie).send({});
    expect(lowRes.status).toBe(409);
    expect(lowRes.body.code).toBe('INSUFFICIENT_POINTS');
    expect(lowRes.body.message).toBe('You or your opponent do not have enough available Points');

    // Top up Bob -> two simultaneous accepts: exactly one succeeds and escrow holds once
    await creditPoints(innerEconomy, bob.userId, 10, 'seed-b2');
    escrowCalls.length = 0;
    const [a1, a2] = await Promise.all([
      request(app).post(`/api/challenges/${cid}/accept`).set('Cookie', bob.cookie).send({ wager: 999 }),
      request(app).post(`/api/challenges/${cid}/accept`).set('Cookie', bob.cookie).send({}),
    ]);

    expect([a1.status, a2.status].sort()).toEqual([200, 409]);
    expect(escrowCalls).toHaveLength(1);
    expect(escrowCalls[0]).toEqual({
      challengeId: cid,
      senderId: alice.userId,
      recipientId: bob.userId,
      wager: 50,
    });
    expect(innerEconomy.getWalletState(alice.userId)).toEqual({
      pointsBalance: 0,
      reservedPoints: 50,
      coinsBalance: 0,
    });
    expect(innerEconomy.getWalletState(bob.userId)).toEqual({
      pointsBalance: 0,
      reservedPoints: 50,
      coinsBalance: 0,
    });

    // Cancel or reject after ACCEPTED fails
    expect((await request(app).post(`/api/challenges/${cid}/cancel`).set('Cookie', alice.cookie).send({})).status).toBe(409);
    expect((await request(app).post(`/api/challenges/${cid}/reject`).set('Cookie', bob.cookie).send({})).status).toBe(409);
  });

  it('12 & 17. rejects accept at/after deadline and list derives displayState EXPIRED without writing DB', async () => {
    const clock = new FixedClock('2026-11-29T10:00:00.000Z');
    const { app, innerEconomy, escrowCalls } = await buildTestApp(clock);
    const alice = await createStudent(app, 'exp1@example.com', 'ExpOne');
    const bob = await createStudent(app, 'exp2@example.com', 'ExpTwo');
    await creditPoints(innerEconomy, alice.userId, 50, 'exp-a');
    await creditPoints(innerEconomy, bob.userId, 50, 'exp-b');

    const sent = await request(app)
      .post('/api/challenges')
      .set('Cookie', alice.cookie)
      .send({ recipientId: bob.userId, wager: 25, deadline: '2026-11-29T12:00:00.000Z' });
    const cid = sent.body.id as string;

    clock.set('2026-11-29T12:00:00.000Z'); // exactly at deadline
    // Re-sign in because access cookies expire after 1 hour.
    const bobSignIn = await request(app)
      .post('/api/auth/sign-in')
      .send({ email: 'exp2@example.com', password: 'password123' });
    const aliceSignIn = await request(app)
      .post('/api/auth/sign-in')
      .send({ email: 'exp1@example.com', password: 'password123' });
    expect(bobSignIn.status).toBe(200);
    expect(aliceSignIn.status).toBe(200);
    const bobCookie = getAccessCookie(bobSignIn);
    const aliceCookie = getAccessCookie(aliceSignIn);

    const acc = await request(app).post(`/api/challenges/${cid}/accept`).set('Cookie', bobCookie).send({});
    expect(acc.status).toBe(409);
    expect(acc.body.code).toBe('CHALLENGE_EXPIRED');
    expect(escrowCalls).toEqual([]);

    const listRes = await request(app).get('/api/challenges').set('Cookie', aliceCookie);
    expect(listRes.status).toBe(200);
    expect(listRes.body.challenges).toHaveLength(1);
    expect(listRes.body.challenges[0]).toMatchObject({
      id: cid,
      role: 'sender',
      opponentId: bob.userId,
      wager: 25,
      state: 'PENDING',
      displayState: 'EXPIRED',
      acceptedAt: null,
    });
  });
});
