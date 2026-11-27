import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import request from 'supertest';
import { checkDatabaseHealth } from '../src/data-access/db.js';
import { createApp } from '../src/presentation/app.js';
import {
  DEV_AUTH_DEFAULT_EMAIL,
  DEV_AUTH_DEFAULT_TIMEZONE,
  DEV_AUTH_DEFAULT_USER_ID,
} from '../src/presentation/middleware/dev-auth.middleware.js';
import { createTestPool } from './setup/test-db.js';

describe('Health endpoint and dev auth stub (Key Check 4)', () => {
  let pool: Pool;

  beforeAll(() => {
    pool = createTestPool();
  });

  afterAll(async () => {
    await pool.end();
  });

  it('GET /api/health returns 200 with ok status against live PostgreSQL', async () => {
    const app = createApp({
      checkHealth: () => checkDatabaseHealth(pool),
      authMode: 'supabase', // health must remain public even when dev auth is off
    });

    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok', db: 'ok' });
  });

  it('GET /api/health returns 503 when database check fails', async () => {
    const app = createApp({
      checkHealth: async () => false,
      authMode: 'dev',
    });

    const res = await request(app).get('/api/health');
    expect(res.status).toBe(503);
    expect(res.body.status).toBe('error');
  });

  it('dev auth stub is inactive unless AUTH_MODE=dev', async () => {
    const app = createApp({
      checkHealth: async () => true,
      authMode: 'supabase',
      mountApiRoutes(router) {
        router.get('/probe', (req, res) => {
          res.json({ context: req.context });
        });
      },
    });

    const res = await request(app).get('/api/probe');
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('UNAUTHORIZED');
  });

  it('dev auth stub injects userId and userTimezone and enforces 409 PROFILE_INCOMPLETE (ADR-001, ADR-005)', async () => {
    const app = createApp({
      checkHealth: async () => true,
      authMode: 'dev',
      mountApiRoutes(router) {
        router.get('/me', (req, res) => res.json(req.context));
        router.post('/profile/setup', (req, res) => res.json(req.context));
        router.get('/tasks-probe', (req, res) => res.json(req.context));
      },
    });

    // Default injected context
    const defaultRes = await request(app).get('/api/tasks-probe');
    expect(defaultRes.status).toBe(200);
    expect(defaultRes.body).toEqual({
      userId: DEV_AUTH_DEFAULT_USER_ID,
      userTimezone: DEV_AUTH_DEFAULT_TIMEZONE,
      userEmail: DEV_AUTH_DEFAULT_EMAIL,
      profileComplete: true,
    });

    // Custom dev headers
    const customRes = await request(app)
      .get('/api/tasks-probe')
      .set('x-dev-user-id', '11111111-1111-1111-1111-111111111111')
      .set('x-dev-user-timezone', 'Asia/Karachi');
    expect(customRes.status).toBe(200);
    expect(customRes.body).toEqual({
      userId: '11111111-1111-1111-1111-111111111111',
      userTimezone: 'Asia/Karachi',
      userEmail: DEV_AUTH_DEFAULT_EMAIL,
      profileComplete: true,
    });

    // Incomplete profile blocks protected routes with 409 PROFILE_INCOMPLETE
    const blockedRes = await request(app)
      .get('/api/tasks-probe')
      .set('x-dev-profile-incomplete', 'true');
    expect(blockedRes.status).toBe(409);
    expect(blockedRes.body.code).toBe('PROFILE_INCOMPLETE');

    // /api/me and /api/profile/setup remain allowed when profile is incomplete
    const meRes = await request(app)
      .get('/api/me')
      .set('x-dev-profile-incomplete', 'true');
    expect(meRes.status).toBe(200);
    expect(meRes.body.profileComplete).toBe(false);

    const setupRes = await request(app)
      .post('/api/profile/setup')
      .set('x-dev-profile-incomplete', 'true')
      .send({});
    expect(setupRes.status).toBe(200);
    expect(setupRes.body.profileComplete).toBe(false);
  });
});
