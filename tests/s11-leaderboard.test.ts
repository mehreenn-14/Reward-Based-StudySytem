import { createServer, type Server } from 'node:http';
import express, { type Response } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { withTransaction } from '../src/data-access/tx.js';
import { PgEconomyService } from '../src/economy/index.js';
import { createApp } from '../src/presentation/app.js';
import { createLeaderboardRouter } from '../src/presentation/controllers/leaderboard.controller.js';
import { ACCESS_TOKEN_COOKIE } from '../src/presentation/middleware/cookies.js';
import { createLocalJoseJwtVerifier } from '../src/presentation/middleware/jwt-verifier.js';
import { LeaderboardBroadcaster } from '../src/presentation/sse/leaderboard-broadcaster.js';
import { NoopReminderService } from '../src/reminder/index.js';
import { FixedClock, SystemClock } from '../src/shared/clock.js';
import { DOMAIN_CONFIG } from '../src/shared/config.js';
import { createTaskService } from '../src/task/index.js';
import { createUserService, FakeAuthGateway } from '../src/user/index.js';
import {
  cleanTestTables,
  createTestPool,
  ensureTestMigrationsApplied,
} from './setup/test-db.js';

interface Student {
  userId: string;
  displayName: string | null;
}

interface SseFrame {
  event: string;
  data: string | null;
}

interface SseConnection {
  nextFrame(timeoutMs: number): Promise<SseFrame>;
  close(): Promise<void>;
}

async function listen(app: express.Express): Promise<{
  baseUrl: string;
  server: Server;
  close(): Promise<void>;
}> {
  const server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Test server did not bind to a TCP port');
  }
  const port = address.port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    server,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

async function connectSse(url: string, userId?: string): Promise<SseConnection> {
  const controller = new AbortController();
  const headers: HeadersInit = userId ? { 'x-dev-user-id': userId } : {};
  const response = await fetch(url, { headers, signal: controller.signal });
  if (!response.ok || !response.body) {
    throw new Error(`SSE connection failed with status ${response.status}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  return {
    async nextFrame(timeoutMs) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const separator = buffer.indexOf('\n\n');
        if (separator >= 0) {
          const rawFrame = buffer.slice(0, separator);
          buffer = buffer.slice(separator + 2);
          const frame: SseFrame = { event: 'message', data: null };
          for (const line of rawFrame.replace(/\r/g, '').split('\n')) {
            if (line.startsWith('event:')) {
              frame.event = line.slice('event:'.length).trim();
            } else if (line.startsWith('data:')) {
              frame.data = line.slice('data:'.length).trim();
            }
          }
          if (frame.data !== null || frame.event !== 'message') {
            return frame;
          }
          continue;
        }

        const remainingMs = deadline - Date.now();
        let timeout: ReturnType<typeof setTimeout> | undefined;
        const result = await Promise.race([
          reader.read(),
          new Promise<never>((_resolve, reject) => {
            timeout = setTimeout(() => reject(new Error('Timed out waiting for an SSE frame')), remainingMs);
          }),
        ]).finally(() => {
          if (timeout) {
            clearTimeout(timeout);
          }
        });
        if (result.done) {
          throw new Error('SSE stream closed before the expected frame');
        }
        buffer += decoder.decode(result.value, { stream: true });
      }
      throw new Error('Timed out waiting for an SSE frame');
    },
    async close() {
      await reader.cancel();
    },
  };
}

describe('S11 live leaderboard (FR-007, NFR-004, AC-007, ADR-004)', () => {
  let pool: Pool;
  let studentSequence: number;

  beforeAll(async () => {
    pool = createTestPool();
    await ensureTestMigrationsApplied(pool);
  });

  beforeEach(async () => {
    await cleanTestTables(pool);
    studentSequence = 0;
  });

  afterAll(async () => {
    await pool.end();
  });

  async function createStudent(
    displayName: string | null,
    points: number,
    deleted = false,
  ): Promise<Student> {
    studentSequence += 1;
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO user_profiles (auth_subject, display_name, deleted_at)
       VALUES ($1, $2, CASE WHEN $3 THEN now() ELSE NULL END)
       RETURNING id`,
      [`leaderboard-${studentSequence}`, displayName, deleted],
    );
    const userId = rows[0]!.id;
    await pool.query(
      `INSERT INTO wallets (user_id, last_reset_month, points_balance)
       VALUES ($1, '2026-11-01', $2)`,
      [userId, points],
    );
    return { userId, displayName };
  }

  function createEconomy(clock = new SystemClock()): PgEconomyService {
    return new PgEconomyService(pool, clock);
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

  async function connectSseWithCookie(url: string, cookie: string): Promise<SseConnection> {
    const controller = new AbortController();
    const response = await fetch(url, {
      headers: { Cookie: cookie },
      signal: controller.signal,
    });
    if (!response.ok || !response.body) {
      throw new Error(`SSE connection failed with status ${response.status}`);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    return {
      async nextFrame(timeoutMs) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const separator = buffer.indexOf('\n\n');
          if (separator >= 0) {
            const rawFrame = buffer.slice(0, separator);
            buffer = buffer.slice(separator + 2);
            const frame: SseFrame = { event: 'message', data: null };
            for (const line of rawFrame.replace(/\r/g, '').split('\n')) {
              if (line.startsWith('event:')) {
                frame.event = line.slice('event:'.length).trim();
              } else if (line.startsWith('data:')) {
                frame.data = line.slice('data:'.length).trim();
              }
            }
            if (frame.data !== null || frame.event !== 'message') {
              return frame;
            }
            continue;
          }

          const remainingMs = deadline - Date.now();
          let timeout: ReturnType<typeof setTimeout> | undefined;
          const result = await Promise.race([
            reader.read(),
            new Promise<never>((_resolve, reject) => {
              timeout = setTimeout(
                () => reject(new Error('Timed out waiting for an SSE frame')),
                remainingMs,
              );
            }),
          ]).finally(() => {
            if (timeout) {
              clearTimeout(timeout);
            }
          });
          if (result.done) {
            throw new Error('SSE stream closed before the expected frame');
          }
          buffer += decoder.decode(result.value, { stream: true });
        }
        throw new Error('Timed out waiting for an SSE frame');
      },
      async close() {
        await reader.cancel();
      },
    };
  }

  it.each([9, 10, 11])('returns top 10 plus one own row with %i eligible Students', async (count) => {
    const students: Student[] = [];
    for (let index = 0; index < count; index += 1) {
      students.push(await createStudent(`Student ${String(index).padStart(2, '0')}`, count - index));
    }

    const snapshots = await createEconomy().getLeaderboard([students[count - 1]!.userId]);
    const rows = snapshots[students[count - 1]!.userId]!;
    const expectedCount = count <= DOMAIN_CONFIG.LEADERBOARD_TOP_ROWS
      ? count
      : DOMAIN_CONFIG.LEADERBOARD_TOP_ROWS + 1;

    expect(rows).toHaveLength(expectedCount);
    expect(new Set(rows.map((row) => row.displayName)).size).toBe(expectedCount);
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual(['displayName', 'rank', 'totalPoints']);
    }
  });

  it('does not duplicate a viewer already in the top 10', async () => {
    const students: Student[] = [];
    for (let index = 0; index < 11; index += 1) {
      students.push(await createStudent(`Student ${index}`, 100 - index));
    }

    const rows = (await createEconomy().getLeaderboard([students[0]!.userId]))[
      students[0]!.userId
    ]!;
    expect(rows).toHaveLength(DOMAIN_CONFIG.LEADERBOARD_TOP_ROWS);
    expect(rows.filter((row) => row.displayName === students[0]!.displayName)).toHaveLength(1);
  });

  it('returns the viewer’s true rank across all eligible Students (position 40)', async () => {
    const students: Student[] = [];
    for (let index = 0; index < 40; index += 1) {
      students.push(await createStudent(`Student ${String(index).padStart(2, '0')}`, 500 - index * 10));
    }

    const viewer = students[39]!;
    const ownRow = (await createEconomy().getLeaderboard([viewer.userId]))[viewer.userId]!.at(-1)!;
    expect(ownRow).toMatchObject({ rank: 40, displayName: viewer.displayName, totalPoints: 110 });
  });

  it('shares tied ranks (1, 2, 2, 4) and cuts a tie crossing row 10 by display name then user id', async () => {
    const first = await createStudent('Alpha', 100);
    const secondA = await createStudent('Beta', 80);
    const secondB = await createStudent('Gamma', 80);
    const fourth = await createStudent('Delta', 60);

    const economy = createEconomy();
    const smallRows = (await economy.getLeaderboard([fourth.userId]))[fourth.userId]!;
    expect(smallRows).toEqual([
      { rank: 1, displayName: first.displayName, totalPoints: 100 },
      { rank: 2, displayName: secondA.displayName, totalPoints: 80 },
      { rank: 2, displayName: secondB.displayName, totalPoints: 80 },
      { rank: 4, displayName: fourth.displayName, totalPoints: 60 },
    ]);

    const tieGroup: Student[] = [];
    for (let index = 0; index < 9; index += 1) {
      tieGroup.push(await createStudent(`Tie ${String(index).padStart(2, '0')}`, 10));
    }

    const viewer = tieGroup[8]!;
    const rows = (await economy.getLeaderboard([viewer.userId]))[viewer.userId]!;
    expect(rows).toHaveLength(DOMAIN_CONFIG.LEADERBOARD_TOP_ROWS + 1);
    expect(rows.slice(0, 4).map((row) => row.rank)).toEqual([1, 2, 2, 4]);
    expect(rows.slice(4, DOMAIN_CONFIG.LEADERBOARD_TOP_ROWS).map((row) => row.displayName)).toEqual(
      tieGroup.slice(0, 6).map((student) => student.displayName),
    );
    expect(rows.slice(4, DOMAIN_CONFIG.LEADERBOARD_TOP_ROWS).every((row) => row.rank === 5)).toBe(true);
    expect(rows.at(-1)).toEqual({ rank: 5, displayName: viewer.displayName, totalPoints: 10 });
  });

  it('excludes Students without a display name and deleted Students', async () => {
    const active: Student[] = [];
    for (let index = 0; index < 10; index += 1) {
      active.push(await createStudent(`Active ${index}`, 100 - index));
    }
    await createStudent(null, 1000);
    await createStudent('Deleted Student', 2000, true);

    const viewer = active[9]!;
    const rows = (await createEconomy().getLeaderboard([viewer.userId]))[viewer.userId]!;
    expect(rows).toHaveLength(10);
    expect(rows.some((row) => row.displayName === null)).toBe(false);
    expect(rows.some((row) => row.displayName === 'Deleted Student')).toBe(false);
  });

  it('keeps rank unchanged when Points move from available to reserved', async () => {
    await createStudent('Leading Student', 20);
    const viewer = await createStudent('Staking Student', 10);
    await createStudent('Trailing Student', 5);
    const economy = createEconomy();

    const before = (await economy.getLeaderboard([viewer.userId]))[viewer.userId]!.at(-1)!;
    await pool.query(
      `UPDATE wallets SET points_balance = 4, reserved_points = 6 WHERE user_id = $1`,
      [viewer.userId],
    );
    const after = (await economy.getLeaderboard([viewer.userId]))[viewer.userId]!.at(-1)!;

    expect(after).toEqual(before);
  });

  it('publishes PointsChanged after a stale-wallet reset even when the new award has no Points', async () => {
    const staleStudent = await createStudent('Stale Student', 10);
    await pool.query(`UPDATE wallets SET last_reset_month = '2026-10-01' WHERE user_id = $1`, [
      staleStudent.userId,
    ]);
    const events: string[] = [];
    const clock = new FixedClock('2026-11-27T00:00:00.000Z');
    const economy = new PgEconomyService(pool, clock, (event) => {
      events.push(event.userId);
    });

    await withTransaction(pool, (tx) =>
      economy.award(tx, {
        userId: staleStudent.userId,
        key: 'stale-wallet-zero-points-award',
        points: 0,
        coins: 1,
      }),
    );

    expect(events).toEqual([staleStudent.userId]);
  });

  it('broadcasts committed changes within five seconds and coalesces mutations', async () => {
    const viewer = await createStudent('Viewer', 0);
    const earner = await createStudent('Earner', 0);
    const clock = new SystemClock();
    let economy: PgEconomyService;
    let queryCount = 0;
    const broadcaster = new LeaderboardBroadcaster(
      async (connectedUserIds) => {
        queryCount += 1;
        return economy.getLeaderboard(connectedUserIds);
      },
      clock,
    );
    const commitTimes: number[] = [];
    economy = new PgEconomyService(pool, clock, () => {
      const committedAt = clock.now();
      commitTimes.push(committedAt.getTime());
      broadcaster.markDirty(committedAt);
    });
    const app = createApp({
      checkHealth: async () => true,
      authMode: 'dev',
      leaderboardBroadcaster: broadcaster,
      clock,
    });
    const listener = await listen(app);
    let connection: SseConnection | undefined;

    try {
      connection = await connectSse(`${listener.baseUrl}/api/leaderboard`, viewer.userId);
      const initialFrame = await connection.nextFrame(DOMAIN_CONFIG.LEADERBOARD_TICK_MS * 5);
      expect(initialFrame.event).toBe('message');
      expect(JSON.parse(initialFrame.data!).rows).toHaveLength(2);
      const initialQueryCount = queryCount;

      await withTransaction(pool, async (tx) => {
        for (let index = 0; index < 10; index += 1) {
          await economy.award(tx, {
            userId: earner.userId,
            key: `leaderboard-award-${index}`,
            points: 1,
            coins: 0,
          });
        }
      });

      const updateFrame = await connection.nextFrame(DOMAIN_CONFIG.LEADERBOARD_TICK_MS * 5);
      const payload = JSON.parse(updateFrame.data!) as { rows: Record<string, unknown>[] };
      expect(updateFrame.event).toBe('message');
      expect(payload.rows.some((row) => row.displayName === 'Earner')).toBe(true);
      expect(Object.keys(payload).sort()).toEqual(['rows']);
      for (const row of payload.rows) {
        expect(Object.keys(row).sort()).toEqual(['displayName', 'rank', 'totalPoints']);
      }

      const measuredLatency = broadcaster.lastDeliveryLatencyMs!;
      console.log(`S11 server-side commit-to-SSE-write: ${measuredLatency} ms`);
      expect(commitTimes).toHaveLength(10);
      expect(measuredLatency).toBeLessThanOrEqual(DOMAIN_CONFIG.LEADERBOARD_MAX_UPDATE_MS);
      expect(queryCount - initialQueryCount).toBe(1);
    } finally {
      await connection?.close();
      broadcaster.shutdown();
      await listener.close();
    }
  });

  it('rejects unauthenticated SSE requests', async () => {
    const broadcaster = new LeaderboardBroadcaster(async () => ({}));
    const app = createApp({
      checkHealth: async () => true,
      authMode: 'supabase',
      leaderboardBroadcaster: broadcaster,
    });

    try {
      const response = await request(app).get('/api/leaderboard');
      expect(response.status).toBe(401);
      expect(response.body.code).toBe('UNAUTHORIZED');
    } finally {
      broadcaster.shutdown();
    }
  });

  it('rejects incomplete profiles with 409 PROFILE_INCOMPLETE on GET /api/leaderboard (ADR-001, ADR-004)', async () => {
    const clock = new FixedClock('2026-11-27T10:00:00.000Z');
    const authGateway = await FakeAuthGateway.create({ clock });
    const economyService = new PgEconomyService(pool, clock);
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
    const broadcaster = new LeaderboardBroadcaster(
      (ids) => economyService.getLeaderboard(ids),
      clock,
    );
    const app = createApp({
      checkHealth: async () => true,
      authMode: 'supabase',
      userService,
      economyService,
      jwtVerifier,
      leaderboardBroadcaster: broadcaster,
      clock,
    });

    try {
      const signUp = await request(app)
        .post('/api/auth/sign-up')
        .send({ email: 'incomplete-s11@example.com', password: 'password123' });
      expect(signUp.status).toBe(201);
      const cookie = getAccessCookie(signUp);

      const response = await request(app).get('/api/leaderboard').set('Cookie', cookie);
      expect(response.status).toBe(409);
      expect(response.body.code).toBe('PROFILE_INCOMPLETE');
    } finally {
      broadcaster.shutdown();
    }
  });

  it('pushes live SSE update with real cookie auth on Task completion and publishes nothing on rollback (FR-007, NFR-004, AC-007, ADR-001, ADR-004)', async () => {
    const clock = new SystemClock();
    const authGateway = await FakeAuthGateway.create({ clock });
    let broadcaster: LeaderboardBroadcaster | undefined;
    let pointsChangedCount = 0;
    const economyService = new PgEconomyService(pool, clock, () => {
      pointsChangedCount += 1;
      broadcaster?.markDirty(clock.now());
    });
    broadcaster = new LeaderboardBroadcaster(
      (ids) => economyService.getLeaderboard(ids),
      clock,
    );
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
      economyService,
      taskService,
      jwtVerifier,
      leaderboardBroadcaster: broadcaster,
      clock,
    });
    const listener = await listen(app);
    let connection: SseConnection | undefined;

    try {
      const signUpA = await request(app)
        .post('/api/auth/sign-up')
        .send({ email: 'viewer-s11@example.com', password: 'password123' });
      expect(signUpA.status).toBe(201);
      const cookieA = getAccessCookie(signUpA);
      const setupA = await request(app)
        .post('/api/profile/setup')
        .set('Cookie', cookieA)
        .send({ displayName: 'ViewerS11', timezone: 'UTC' });
      expect(setupA.status).toBe(200);

      const signUpB = await request(app)
        .post('/api/auth/sign-up')
        .send({ email: 'earner-s11@example.com', password: 'password123' });
      expect(signUpB.status).toBe(201);
      const cookieB = getAccessCookie(signUpB);
      const setupB = await request(app)
        .post('/api/profile/setup')
        .set('Cookie', cookieB)
        .send({ displayName: 'EarnerS11', timezone: 'UTC' });
      expect(setupB.status).toBe(200);
      const earnerId = setupB.body.id as string;

      connection = await connectSseWithCookie(`${listener.baseUrl}/api/leaderboard`, cookieA);
      const initialFrame = await connection.nextFrame(DOMAIN_CONFIG.LEADERBOARD_TICK_MS * 5);
      const initialRows = (JSON.parse(initialFrame.data!) as { rows: { rank: number; displayName: string; totalPoints: number }[] }).rows;
      expect(initialRows).toEqual([
        { rank: 1, displayName: 'EarnerS11', totalPoints: 0 },
        { rank: 1, displayName: 'ViewerS11', totalPoints: 0 },
      ]);

      // Rolled-back award must never publish PointsChanged or mark the broadcaster dirty
      await expect(
        withTransaction(pool, async (tx) => {
          await economyService.award(tx, {
            userId: earnerId,
            key: 'rollback-s11-check',
            points: 5,
            coins: 30,
          });
          throw new Error('force rollback');
        }),
      ).rejects.toThrow('force rollback');
      expect(pointsChangedCount).toBe(0);

      // Completing a real Task commits Points -> tx.afterCommit -> SSE push within 5 seconds
      const createdTask = await request(app)
        .post('/api/tasks')
        .set('Cookie', cookieB)
        .send({ title: 'Live rank task', targetDate: '2026-11-27', priority: 'HIGH' });
      expect(createdTask.status).toBe(201);

      const completedTask = await request(app)
        .post(`/api/tasks/${createdTask.body.id}/complete`)
        .set('Cookie', cookieB)
        .send({});
      expect(completedTask.status).toBe(200);
      expect(pointsChangedCount).toBe(1);

      const updateFrame = await connection.nextFrame(DOMAIN_CONFIG.LEADERBOARD_MAX_UPDATE_MS);
      const updatedRows = (JSON.parse(updateFrame.data!) as { rows: Record<string, unknown>[] }).rows;
      expect(updatedRows).toEqual([
        { rank: 1, displayName: 'EarnerS11', totalPoints: DOMAIN_CONFIG.TASK_POINTS },
        { rank: 2, displayName: 'ViewerS11', totalPoints: 0 },
      ]);
      for (const row of updatedRows) {
        expect(Object.keys(row).sort()).toEqual(['displayName', 'rank', 'totalPoints']);
      }
      expect(broadcaster.lastDeliveryLatencyMs).not.toBeNull();
      expect(broadcaster.lastDeliveryLatencyMs!).toBeLessThanOrEqual(
        DOMAIN_CONFIG.LEADERBOARD_MAX_UPDATE_MS,
      );
    } finally {
      await connection?.close();
      broadcaster.shutdown();
      await listener.close();
    }
  });

  it('returns 503 SERVICE_UNAVAILABLE when LEADERBOARD_MAX_CONNECTIONS is reached (ADR-004)', async () => {
    const broadcaster = new LeaderboardBroadcaster(async () => ({}));
    const app = createApp({
      checkHealth: async () => true,
      authMode: 'dev',
      leaderboardBroadcaster: broadcaster,
    });

    try {
      for (let i = 0; i < DOMAIN_CONFIG.LEADERBOARD_MAX_CONNECTIONS; i += 1) {
        const fakeRes = { destroyed: true, writableEnded: true } as unknown as Response;
        broadcaster.addClient({ userId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, res: fakeRes });
      }
      expect(broadcaster.clientCount).toBe(DOMAIN_CONFIG.LEADERBOARD_MAX_CONNECTIONS);

      const response = await request(app).get('/api/leaderboard');
      expect(response.status).toBe(503);
      expect(response.body.code).toBe('SERVICE_UNAVAILABLE');
    } finally {
      broadcaster.shutdown();
    }
  });

  it('closes the stream at the authenticated token expiry', async () => {
    const clock = new FixedClock('2026-11-27T00:00:00.000Z');
    const broadcaster = new LeaderboardBroadcaster(async () => ({}), clock);
    const app = express();
    app.use((req, _res, next) => {
      req.context = {
        userId: '00000000-0000-0000-0000-000000000001',
        userTimezone: 'UTC',
        userEmail: 'expiry@example.com',
        profileComplete: true,
      };
      req.authTokenExpiresAt = new Date(clock.now().getTime() + 50);
      next();
    });
    app.use('/api/leaderboard', createLeaderboardRouter(broadcaster, clock));
    const listener = await listen(app);
    let connection: SseConnection | undefined;

    try {
      connection = await connectSse(`${listener.baseUrl}/api/leaderboard`);
      const expiryFrame = await connection.nextFrame(DOMAIN_CONFIG.LEADERBOARD_TICK_MS);
      expect(expiryFrame.event).toBe('auth-expired');
      expect(broadcaster.clientCount).toBe(0);
    } finally {
      await connection?.close();
      broadcaster.shutdown();
      await listener.close();
    }
  });
});
