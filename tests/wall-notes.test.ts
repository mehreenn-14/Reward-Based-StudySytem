import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import request from 'supertest';
import { createApp } from '../src/presentation/app.js';
import { ACCESS_TOKEN_COOKIE } from '../src/presentation/middleware/cookies.js';
import { createLocalJoseJwtVerifier } from '../src/presentation/middleware/jwt-verifier.js';
import { NoopReminderService } from '../src/reminder/index.js';
import { FixedClock } from '../src/shared/clock.js';
import { InMemoryEconomyService } from '../src/economy/index.js';
import { createUserService, FakeAuthGateway } from '../src/user/index.js';
import { createWallNoteService } from '../src/wall-note/index.js';
import {
  cleanTestTables,
  createTestPool,
  ensureTestMigrationsApplied,
} from './setup/test-db.js';

describe('Personal Wall Notes (FR-015, BR-023, AC-025, ADR-007)', () => {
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

  async function buildTestApp() {
    const clock = new FixedClock('2026-11-29T10:00:00.000Z');
    const authGateway = await FakeAuthGateway.create({ clock });
    const economyService = new InMemoryEconomyService(clock);
    const reminderService = new NoopReminderService();
    const wallNoteService = createWallNoteService(pool, clock);
    const userService = createUserService({
      pool,
      economyService,
      reminderService,
      wallNoteService,
      authGateway,
      clock,
      appBaseUrl: 'http://localhost:5173',
    });
    const jwtVerifier = createLocalJoseJwtVerifier({
      jwks: authGateway.getJwks(),
      issuer: authGateway.issuer,
      clock,
    });
    return {
      app: createApp({
        checkHealth: async () => true,
        authMode: 'supabase',
        userService,
        wallNoteService,
        jwtVerifier,
      }),
      wallNoteService,
    };
  }

  async function createStudent(
    app: ReturnType<typeof createApp>,
    email: string,
    displayName: string,
  ): Promise<string> {
    const signUp = await request(app)
      .post('/api/auth/sign-up')
      .send({ email, password: 'Password123!' });
    expect(signUp.status).toBe(201);
    const cookieHeader = signUp.headers['set-cookie'];
    const cookies = !cookieHeader ? [] : Array.isArray(cookieHeader) ? cookieHeader : [cookieHeader];
    const accessCookie = cookies.find((cookie) => cookie.startsWith(`${ACCESS_TOKEN_COOKIE}=`));
    expect(accessCookie).toBeDefined();
    const cookie = accessCookie!.split(';')[0]!;
    const setup = await request(app)
      .post('/api/profile/setup')
      .set('Cookie', cookie)
      .send({ displayName, timezone: 'UTC' });
    expect(setup.status).toBe(200);
    return cookie;
  }

  it('trims and validates note text, supports owner-only CRUD, and lists newest first', async () => {
    const { app } = await buildTestApp();
    const alice = await createStudent(app, 'alice@example.com', 'AliceWall');
    const bob = await createStudent(app, 'bob@example.com', 'BobWall');

    await request(app).get('/api/wall-notes').expect(401);
    await request(app).post('/api/wall-notes').set('Cookie', alice).send({ text: '   ' }).expect(400);
    await request(app)
      .post('/api/wall-notes')
      .set('Cookie', alice)
      .send({ text: 'x'.repeat(501) })
      .expect(400);

    const first = await request(app)
      .post('/api/wall-notes')
      .set('Cookie', alice)
      .send({ text: '  Remember to rest  ' });
    expect(first.status).toBe(201);
    expect(first.body.text).toBe('Remember to rest');

    const second = await request(app)
      .post('/api/wall-notes')
      .set('Cookie', alice)
      .send({ text: 'A later thought' });
    expect(second.status).toBe(201);

    const list = await request(app).get('/api/wall-notes').set('Cookie', alice);
    expect(list.status).toBe(200);
    expect(list.body.notes.map((note: { id: string }) => note.id)).toEqual([
      second.body.id,
      first.body.id,
    ]);

    const bobList = await request(app).get('/api/wall-notes').set('Cookie', bob);
    expect(bobList.body.notes).toEqual([]);
    await request(app)
      .patch(`/api/wall-notes/${first.body.id}`)
      .set('Cookie', bob)
      .send({ text: 'not yours' })
      .expect(404);
    await request(app)
      .delete(`/api/wall-notes/${first.body.id}`)
      .set('Cookie', bob)
      .send({})
      .expect(404);

    const updated = await request(app)
      .patch(`/api/wall-notes/${first.body.id}`)
      .set('Cookie', alice)
      .send({ text: 'Updated thought' });
    expect(updated.status).toBe(200);
    expect(updated.body.text).toBe('Updated thought');
    await request(app)
      .delete(`/api/wall-notes/${first.body.id}`)
      .set('Cookie', alice)
      .send({})
      .expect(204);
  });

  it('accepts 500 trimmed characters and rejects fields outside the note contract', async () => {
    const { app } = await buildTestApp();
    const alice = await createStudent(app, 'alice@example.com', 'AliceBounds');
    const maxLength = await request(app)
      .post('/api/wall-notes')
      .set('Cookie', alice)
      .send({ text: `${'x'.repeat(500)}  ` });
    expect(maxLength.status).toBe(201);
    expect(maxLength.body.text).toHaveLength(500);
    const unicodeLength = await request(app)
      .post('/api/wall-notes')
      .set('Cookie', alice)
      .send({ text: '😀'.repeat(500) });
    expect(unicodeLength.status).toBe(201);
    await request(app)
      .post('/api/wall-notes')
      .set('Cookie', alice)
      .send({ text: '😀'.repeat(501) })
      .expect(400);

    await request(app)
      .post('/api/wall-notes')
      .set('Cookie', alice)
      .send({ text: 'Valid note', title: 'Not allowed' })
      .expect(400);
  });

  it('serializes concurrent creates so the per-Student limit cannot be exceeded', async () => {
    const { app } = await buildTestApp();
    const alice = await createStudent(app, 'alice@example.com', 'AliceCap');

    for (let index = 0; index < 8; index += 1) {
      await request(app)
        .post('/api/wall-notes')
        .set('Cookie', alice)
        .send({ text: `Existing note ${index}` })
        .expect(201);
    }

    const concurrent = await Promise.all(
      Array.from({ length: 5 }, (_, index) =>
        request(app)
          .post('/api/wall-notes')
          .set('Cookie', alice)
          .send({ text: `Concurrent note ${index}` }),
      ),
    );
    expect(concurrent.filter((response) => response.status === 201)).toHaveLength(2);
    expect(concurrent.filter((response) => response.status === 409)).toHaveLength(3);

    const list = await request(app).get('/api/wall-notes').set('Cookie', alice);
    expect(list.body.notes).toHaveLength(10);
  });
});
