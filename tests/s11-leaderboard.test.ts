import { createServer, type Server } from 'node:http';
import express from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { withTransaction } from '../src/data-access/tx.js';
import { PgEconomyService } from '../src/economy/index.js';
import { createApp } from '../src/presentation/app.js';
import { createLeaderboardRouter } from '../src/presentation/controllers/leaderboard.controller.js';
import { LeaderboardBroadcaster } from '../src/presentation/sse/leaderboard-broadcaster.js';
import { FixedClock, SystemClock } from '../src/shared/clock.js';
import { DOMAIN_CONFIG } from '../src/shared/config.js';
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
    return new PgEconomyService(clock, undefined, pool);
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

  it('returns the viewer’s true rank across all eligible Students', async () => {
    const students: Student[] = [];
    for (let index = 0; index < 15; index += 1) {
      students.push(await createStudent(`Student ${index}`, 200 - index * 10));
    }

    const viewer = students[14]!;
    const ownRow = (await createEconomy().getLeaderboard([viewer.userId]))[viewer.userId]!.at(-1)!;
    expect(ownRow).toMatchObject({ rank: 15, displayName: viewer.displayName, totalPoints: 60 });
  });

  it('shares tied ranks and cuts a tie crossing row 10 by display name then user id', async () => {
    const students: Student[] = [];
    for (let index = 0; index < 12; index += 1) {
      students.push(await createStudent(`Student ${String(index).padStart(2, '0')}`, 10));
    }

    const viewer = students[11]!;
    const rows = (await createEconomy().getLeaderboard([viewer.userId]))[viewer.userId]!;
    expect(rows).toHaveLength(DOMAIN_CONFIG.LEADERBOARD_TOP_ROWS + 1);
    expect(rows.slice(0, DOMAIN_CONFIG.LEADERBOARD_TOP_ROWS).map((row) => row.displayName)).toEqual(
      students.slice(0, DOMAIN_CONFIG.LEADERBOARD_TOP_ROWS).map((student) => student.displayName),
    );
    expect(rows.every((row) => row.rank === 1)).toBe(true);
    expect(rows.at(-1)?.displayName).toBe(viewer.displayName);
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
    const economy = new PgEconomyService(
      clock,
      (event) => {
        events.push(event.userId);
      },
      pool,
    );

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
    economy = new PgEconomyService(
      clock,
      () => {
        const committedAt = clock.now();
        commitTimes.push(committedAt.getTime());
        broadcaster.markDirty(committedAt);
      },
      pool,
    );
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

  it('closes the stream at the authenticated token expiry', async () => {
    const clock = new FixedClock('2026-11-27T00:00:00.000Z');
    const broadcaster = new LeaderboardBroadcaster(async () => ({}), clock);
    const app = express();
    app.use((req, _res, next) => {
      req.context = {
        userId: '00000000-0000-0000-0000-000000000001',
        userTimezone: 'UTC',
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
