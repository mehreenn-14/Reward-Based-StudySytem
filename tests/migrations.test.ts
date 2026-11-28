import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { runMigrations } from '../src/data-access/migrate.js';
import {
  assertSafeTestDatabaseUrl,
  cleanTestTables,
  createTestPool,
  resetTestSchema,
} from './setup/test-db.js';

describe('Test database safety guard', () => {
  it('refuses when TEST_DATABASE_URL equals DATABASE_URL', () => {
    expect(() =>
      assertSafeTestDatabaseUrl(
        'postgresql://u:p@localhost:5432/studyplatform_test',
        'postgresql://u:p@localhost:5432/studyplatform_test',
      ),
    ).toThrow(/must not equal DATABASE_URL/);
  });

  it('refuses when database name does not end in _test', () => {
    expect(() =>
      assertSafeTestDatabaseUrl(
        'postgresql://u:p@localhost:5432/studyplatform',
        'postgresql://u:p@localhost:5432/other',
      ),
    ).toThrow(/must end with "_test"/);
  });

  it('accepts a distinct *_test database URL', () => {
    expect(
      assertSafeTestDatabaseUrl(
        'postgresql://u:p@localhost:5432/studyplatform_test',
        'postgresql://u:p@localhost:5432/studyplatform',
      ),
    ).toBe('postgresql://u:p@localhost:5432/studyplatform_test');
  });
});

describe('Migrations and baseline schema (Key Check 1)', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = createTestPool();
    await resetTestSchema(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('applies baseline migration on an empty database and skips it on re-run', async () => {
    const first = await runMigrations(pool);
    expect(first.applied).toContain('202611250000_baseline.sql');
    expect(first.applied).toContain('202611260000_create_tasks.sql');
    expect(first.applied).toContain('202611261000_create_rewards.sql');
    expect(first.applied).toContain('202611261100_create_long_term_goals.sql');
    expect(first.applied).toContain('202611270000_create_reminders.sql');
    expect(first.applied).toContain('202611270000_study_sessions_and_segments.sql');
    expect(first.applied).toContain('202611280000_study_payments.sql');
    expect(first.applied).toContain('202611281200_add_study_payments_day_minutes_total.sql');
    expect(first.skipped).toEqual([]);

    const second = await runMigrations(pool);
    expect(second.applied).toEqual([]);
    expect(second.skipped).toContain('202611250000_baseline.sql');
    expect(second.skipped).toContain('202611260000_create_tasks.sql');
    expect(second.skipped).toContain('202611261000_create_rewards.sql');
    expect(second.skipped).toContain('202611261100_create_long_term_goals.sql');
    expect(second.skipped).toContain('202611270000_create_reminders.sql');
    expect(second.skipped).toContain('202611270000_study_sessions_and_segments.sql');
    expect(second.skipped).toContain('202611280000_study_payments.sql');
    expect(second.skipped).toContain('202611281200_add_study_payments_day_minutes_total.sql');

    const tables = await pool.query<{ table_name: string }>(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'public'
       ORDER BY table_name`,
    );
    const names = tables.rows.map((r) => r.table_name);
    expect(names).toEqual([
      'economy_transactions',
      'long_term_goals',
      'reminder_schedules',
      'rewards',
      'scheduled_reminders',
      'schema_migrations',
      'study_payments',
      'study_segments',
      'study_sessions',
      'system_alerts',
      'tasks',
      'user_profiles',
      'wallets',
    ]);
  });

  describe('Baseline table constraints (ADR-002, ADR-003, ADR-004, ADR-005)', () => {
    beforeEach(async () => {
      await cleanTestTables(pool);
    });

    it('enforces user_profiles columns, nullable display_name, unique auth_subject, and case-insensitive display_name uniqueness', async () => {
      // Multiple profiles with NULL display_name are allowed before setup
      const u1 = await pool.query<{ id: string; user_timezone: string }>(
        `INSERT INTO user_profiles (auth_subject, email) VALUES ('sub-1', 'a@example.com') RETURNING id, user_timezone`,
      );
      const u2 = await pool.query<{ id: string }>(
        `INSERT INTO user_profiles (auth_subject, email) VALUES ('sub-2', 'b@example.com') RETURNING id`,
      );
      expect(u1.rows[0]?.user_timezone).toBe('UTC');
      expect(u2.rows[0]?.id).toBeTruthy();

      // Duplicate auth_subject is rejected
      await expect(
        pool.query(`INSERT INTO user_profiles (auth_subject) VALUES ('sub-1')`),
      ).rejects.toThrow();

      // Case-insensitive unique display_name
      await pool.query(`UPDATE user_profiles SET display_name = 'Alice' WHERE id = $1`, [
        u1.rows[0]?.id,
      ]);
      await expect(
        pool.query(`UPDATE user_profiles SET display_name = 'aLiCe' WHERE id = $1`, [
          u2.rows[0]?.id,
        ]),
      ).rejects.toThrow();
    });

    it('enforces wallets CHECK >= 0, generated total_points, last_reset_month NOT NULL, and wallets_rank_idx', async () => {
      const { rows } = await pool.query<{ id: string }>(
        `INSERT INTO user_profiles (auth_subject) VALUES ('sub-w1') RETURNING id`,
      );
      const userId = rows[0]!.id;

      // last_reset_month is NOT NULL
      await expect(
        pool.query(`INSERT INTO wallets (user_id) VALUES ($1)`, [userId]),
      ).rejects.toThrow();

      // Insert valid wallet and verify generated total_points
      const inserted = await pool.query<{ total_points: number }>(
        `INSERT INTO wallets (user_id, points_balance, reserved_points, coins_balance, last_reset_month)
         VALUES ($1, 15, 10, 50, '2026-11-01')
         RETURNING total_points`,
        [userId],
      );
      expect(inserted.rows[0]?.total_points).toBe(25);

      // Negative balances rejected
      await expect(
        pool.query(`UPDATE wallets SET points_balance = -1 WHERE user_id = $1`, [userId]),
      ).rejects.toThrow();
      await expect(
        pool.query(`UPDATE wallets SET reserved_points = -1 WHERE user_id = $1`, [userId]),
      ).rejects.toThrow();
      await expect(
        pool.query(`UPDATE wallets SET coins_balance = -1 WHERE user_id = $1`, [userId]),
      ).rejects.toThrow();

      // wallets_rank_idx exists
      const idx = await pool.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE tablename = 'wallets' AND indexname = 'wallets_rank_idx'`,
      );
      expect(idx.rows).toHaveLength(1);
    });

    it('enforces economy_transactions kind CHECK and plain UNIQUE award_key with ON CONFLICT DO NOTHING', async () => {
      const { rows } = await pool.query<{ id: string }>(
        `INSERT INTO user_profiles (auth_subject) VALUES ('sub-tx1') RETURNING id`,
      );
      const userId = rows[0]!.id;
      await pool.query(
        `INSERT INTO wallets (user_id, last_reset_month) VALUES ($1, '2026-11-01')`,
        [userId],
      );

      // Invalid kind rejected
      await expect(
        pool.query(
          `INSERT INTO economy_transactions (user_id, kind, points_delta) VALUES ($1, 'INVALID', 5)`,
          [userId],
        ),
      ).rejects.toThrow();

      // Plain ON CONFLICT (award_key) DO NOTHING deduplicates non-null keys
      const first = await pool.query<{ id: string }>(
        `INSERT INTO economy_transactions (user_id, kind, points_delta, coins_delta, award_key, ref_type, ref_id)
         VALUES ($1, 'AWARD', 5, 30, 'task:u1:t1', 'TASK', 't1')
         ON CONFLICT (award_key) DO NOTHING
         RETURNING id`,
        [userId],
      );
      expect(first.rows).toHaveLength(1);

      const duplicate = await pool.query<{ id: string }>(
        `INSERT INTO economy_transactions (user_id, kind, points_delta, coins_delta, award_key)
         VALUES ($1, 'AWARD', 5, 30, 'task:u1:t1')
         ON CONFLICT (award_key) DO NOTHING
         RETURNING id`,
        [userId],
      );
      expect(duplicate.rows).toHaveLength(0);

      // Multiple NULL award_keys are allowed (e.g. escrow rows)
      await pool.query(
        `INSERT INTO economy_transactions (user_id, kind, points_delta, reserved_delta)
         VALUES ($1, 'ESCROW_HOLD', -10, 10)`,
        [userId],
      );
      await pool.query(
        `INSERT INTO economy_transactions (user_id, kind, points_delta, reserved_delta)
         VALUES ($1, 'ESCROW_REFUND', 10, -10)`,
        [userId],
      );

      const count = await pool.query<{ c: string }>(
        `SELECT COUNT(*) AS c FROM economy_transactions WHERE user_id = $1`,
        [userId],
      );
      expect(Number(count.rows[0]?.c)).toBe(3);
    });

    it('enforces tasks columns (DATE target_date, no status column), priority CHECK, and partial open-tasks index (FR-002, FR-003, ADR-003)', async () => {
      const { rows } = await pool.query<{ id: string }>(
        `INSERT INTO user_profiles (auth_subject) VALUES ('sub-task1') RETURNING id`,
      );
      const userId = rows[0]!.id;

      // Verify columns: no status column, target_date is date
      const cols = await pool.query<{ column_name: string; data_type: string }>(
        `SELECT column_name, data_type
         FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'tasks'
         ORDER BY column_name`,
      );
      const colMap = Object.fromEntries(cols.rows.map((c) => [c.column_name, c.data_type]));
      expect(Object.keys(colMap)).toEqual([
        'created_at',
        'id',
        'is_completed',
        'priority',
        'target_date',
        'title',
        'user_id',
      ]);
      expect(colMap.target_date).toBe('date');
      expect(colMap.status).toBeUndefined();

      // Valid insert defaults is_completed to false
      const inserted = await pool.query<{ is_completed: boolean }>(
        `INSERT INTO tasks (user_id, title, priority, target_date)
         VALUES ($1, 'Read ADR-003', 'HIGH', '2026-11-26')
         RETURNING is_completed`,
        [userId],
      );
      expect(inserted.rows[0]?.is_completed).toBe(false);

      // Invalid priority rejected by CHECK
      await expect(
        pool.query(
          `INSERT INTO tasks (user_id, title, priority, target_date)
           VALUES ($1, 'Bad priority', 'URGENT', '2026-11-26')`,
          [userId],
        ),
      ).rejects.toThrow();

      // Partial index on (user_id, target_date) WHERE is_completed = false exists
      const idx = await pool.query<{ indexname: string; indexdef: string }>(
        `SELECT indexname, indexdef
         FROM pg_indexes
         WHERE tablename = 'tasks' AND indexname = 'tasks_user_target_date_open_idx'`,
      );
      expect(idx.rows).toHaveLength(1);
      expect(idx.rows[0]?.indexdef).toMatch(/\(user_id, target_date\)/);
      expect(idx.rows[0]?.indexdef).toMatch(/WHERE \(is_completed = false\)/);
    });

    it('enforces study_sessions and study_segments constraints and partial unique indexes (FR-004, BR-019, ADR-003)', async () => {
      const { rows } = await pool.query<{ id: string }>(
        `INSERT INTO user_profiles (auth_subject) VALUES ('sub-study1') RETURNING id`,
      );
      const userId = rows[0]!.id;

      // Invalid state rejected by CHECK
      await expect(
        pool.query(
          `INSERT INTO study_sessions (user_id, state, timezone, started_at, last_heartbeat_at)
           VALUES ($1, 'INVALID', 'UTC', now(), now())`,
          [userId],
        ),
      ).rejects.toThrow();

      // One ACTIVE session allowed
      const s1 = await pool.query<{ id: string }>(
        `INSERT INTO study_sessions (user_id, state, timezone, started_at, last_heartbeat_at)
         VALUES ($1, 'ACTIVE', 'Asia/Karachi', now(), now())
         RETURNING id`,
        [userId],
      );
      const sessionId = s1.rows[0]!.id;

      // Second ACTIVE or PAUSED session for same user rejected by partial unique index
      await expect(
        pool.query(
          `INSERT INTO study_sessions (user_id, state, timezone, started_at, last_heartbeat_at)
           VALUES ($1, 'PAUSED', 'Asia/Karachi', now(), now())`,
          [userId],
        ),
      ).rejects.toThrow();

      // One open segment allowed; second open segment for same session rejected
      await pool.query(
        `INSERT INTO study_segments (session_id, user_id, local_date, started_at)
         VALUES ($1, $2, '2026-11-27', now())`,
        [sessionId, userId],
      );
      await expect(
        pool.query(
          `INSERT INTO study_segments (session_id, user_id, local_date, started_at)
           VALUES ($1, $2, '2026-11-27', now())`,
          [sessionId, userId],
        ),
      ).rejects.toThrow();

      // Negative segment minutes rejected by CHECK
      await expect(
        pool.query(
          `INSERT INTO study_segments (session_id, user_id, local_date, started_at, ended_at, minutes)
           VALUES ($1, $2, '2026-11-27', now(), now(), -1)`,
          [sessionId, userId],
        ),
      ).rejects.toThrow();

      // Required indexes exist
      const idxs = await pool.query<{ indexname: string }>(
        `SELECT indexname
         FROM pg_indexes
         WHERE indexname IN (
           'study_sessions_one_open_per_user_idx',
           'study_segments_one_open_per_session_idx',
           'study_segments_user_local_date_idx'
         )
         ORDER BY indexname`,
      );
      expect(idxs.rows.map((r) => r.indexname)).toEqual([
        'study_segments_one_open_per_session_idx',
        'study_segments_user_local_date_idx',
        'study_sessions_one_open_per_user_idx',
      ]);
    });

    it('enforces study_payments columns (including day_minutes_total), CHECK >= 0, unique (session_id, event_no, local_date), and user/day index (S6, BR-015, ADR-002, ADR-003)', async () => {
      const { rows } = await pool.query<{ id: string }>(
        `INSERT INTO user_profiles (auth_subject) VALUES ('sub-studypay1') RETURNING id`,
      );
      const userId = rows[0]!.id;
      const s1 = await pool.query<{ id: string }>(
        `INSERT INTO study_sessions (user_id, state, timezone, started_at, last_heartbeat_at)
         VALUES ($1, 'STOPPED', 'UTC', now(), now())
         RETURNING id`,
        [userId],
      );
      const sessionId = s1.rows[0]!.id;

      const cols = await pool.query<{ column_name: string; data_type: string }>(
        `SELECT column_name, data_type
         FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'study_payments'
         ORDER BY column_name`,
      );
      const colMap = Object.fromEntries(cols.rows.map((c) => [c.column_name, c.data_type]));
      expect(Object.keys(colMap)).toEqual([
        'coins_paid',
        'created_at',
        'day_minutes_total',
        'event_no',
        'id',
        'local_date',
        'points_paid',
        'session_id',
        'user_id',
      ]);
      expect(colMap.day_minutes_total).toBe('integer');

      // Omitting day_minutes_total defaults to 0 (keeps S15 test seeds compatible)
      const insertedDefault = await pool.query<{ day_minutes_total: number }>(
        `INSERT INTO study_payments (session_id, user_id, local_date, event_no, coins_paid, points_paid)
         VALUES ($1, $2, '2026-11-28', 1, 10, 5)
         RETURNING day_minutes_total`,
        [sessionId, userId],
      );
      expect(insertedDefault.rows[0]?.day_minutes_total).toBe(0);

      // Duplicate (session_id, event_no, local_date) rejected by UNIQUE constraint
      await expect(
        pool.query(
          `INSERT INTO study_payments (session_id, user_id, local_date, event_no, day_minutes_total, coins_paid, points_paid)
           VALUES ($1, $2, '2026-11-28', 1, 30, 10, 5)`,
          [sessionId, userId],
        ),
      ).rejects.toThrow();

      // Same session_id and event_no on a different local_date (midnight split) is allowed
      await pool.query(
        `INSERT INTO study_payments (session_id, user_id, local_date, event_no, day_minutes_total, coins_paid, points_paid)
         VALUES ($1, $2, '2026-11-29', 1, 20, 6, 3)`,
        [sessionId, userId],
      );

      // Negative day_minutes_total, coins_paid, or points_paid rejected by CHECK >= 0
      await expect(
        pool.query(
          `INSERT INTO study_payments (session_id, user_id, local_date, event_no, day_minutes_total, coins_paid, points_paid)
           VALUES ($1, $2, '2026-11-28', 2, -1, 0, 0)`,
          [sessionId, userId],
        ),
      ).rejects.toThrow();
      await expect(
        pool.query(
          `INSERT INTO study_payments (session_id, user_id, local_date, event_no, day_minutes_total, coins_paid, points_paid)
           VALUES ($1, $2, '2026-11-28', 2, 0, -1, 0)`,
          [sessionId, userId],
        ),
      ).rejects.toThrow();
      await expect(
        pool.query(
          `INSERT INTO study_payments (session_id, user_id, local_date, event_no, day_minutes_total, coins_paid, points_paid)
           VALUES ($1, $2, '2026-11-28', 2, 0, 0, -1)`,
          [sessionId, userId],
        ),
      ).rejects.toThrow();

      const idx = await pool.query<{ indexname: string }>(
        `SELECT indexname
         FROM pg_indexes
         WHERE tablename = 'study_payments' AND indexname = 'study_payments_user_local_date_idx'`,
      );
      expect(idx.rows).toHaveLength(1);
    });

    it('enforces rewards columns (no Task column, no redeemed flag), title CHECK, and cost >= 10 CHECK (FR-013, BR-016, ADR-001)', async () => {
      const { rows } = await pool.query<{ id: string }>(
        `INSERT INTO user_profiles (auth_subject) VALUES ('sub-reward1') RETURNING id`,
      );
      const userId = rows[0]!.id;

      const cols = await pool.query<{ column_name: string; data_type: string }>(
        `SELECT column_name, data_type
         FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'rewards'
         ORDER BY column_name`,
      );
      const colMap = Object.fromEntries(cols.rows.map((c) => [c.column_name, c.data_type]));
      expect(Object.keys(colMap)).toEqual(['cost', 'created_at', 'id', 'title', 'user_id']);
      expect(colMap.cost).toBe('integer');
      expect(colMap.task_id).toBeUndefined();
      expect(colMap.redeemed).toBeUndefined();

      const inserted = await pool.query<{ cost: number }>(
        `INSERT INTO rewards (user_id, title, cost)
         VALUES ($1, 'Coffee break', 10)
         RETURNING cost`,
        [userId],
      );
      expect(inserted.rows[0]?.cost).toBe(10);

      await expect(
        pool.query(
          `INSERT INTO rewards (user_id, title, cost)
           VALUES ($1, 'Too cheap', 9)`,
          [userId],
        ),
      ).rejects.toThrow();

      await expect(
        pool.query(
          `INSERT INTO rewards (user_id, title, cost)
           VALUES ($1, '   ', 10)`,
          [userId],
        ),
      ).rejects.toThrow();
    });

    it('enforces long_term_goals columns (no completion, Points, or Coins columns) and text CHECK (FR-014, AC-017, ADR-001)', async () => {
      const { rows } = await pool.query<{ id: string }>(
        `INSERT INTO user_profiles (auth_subject) VALUES ('sub-goal1') RETURNING id`,
      );
      const userId = rows[0]!.id;

      const cols = await pool.query<{ column_name: string; data_type: string }>(
        `SELECT column_name, data_type
         FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'long_term_goals'
         ORDER BY column_name`,
      );
      const colMap = Object.fromEntries(cols.rows.map((c) => [c.column_name, c.data_type]));
      expect(Object.keys(colMap)).toEqual(['created_at', 'id', 'text', 'user_id']);
      expect(colMap.id).toBe('uuid');
      expect(colMap.user_id).toBe('uuid');
      expect(colMap.text).toBe('text');
      expect(colMap.created_at).toBe('timestamp with time zone');

      const inserted = await pool.query<{ id: string }>(
        `INSERT INTO long_term_goals (user_id, text) VALUES ($1, $2) RETURNING id`,
        [userId, 'a'.repeat(500)],
      );
      expect(inserted.rows).toHaveLength(1);

      await expect(
        pool.query(`INSERT INTO long_term_goals (user_id, text) VALUES ($1, '   ')`, [userId]),
      ).rejects.toThrow();
      await expect(
        pool.query(`INSERT INTO long_term_goals (user_id, text) VALUES ($1, $2)`, [
          userId,
          'b'.repeat(501),
        ]),
      ).rejects.toThrow();

      const idx = await pool.query<{ indexname: string }>(
        `SELECT indexname
         FROM pg_indexes
         WHERE tablename = 'long_term_goals' AND indexname = 'long_term_goals_user_created_idx'`,
      );
      expect(idx.rows).toHaveLength(1);
    });

    it('enforces reminder_schedules, scheduled_reminders, and system_alerts schemas and constraints (FR-011, BR-020, ADR-005)', async () => {
      const { rows } = await pool.query<{ id: string }>(
        `INSERT INTO user_profiles (auth_subject, email) VALUES ('sub-rem1', 'rem@example.com') RETURNING id`,
      );
      const userId = rows[0]!.id;

      const schedCols = await pool.query<{ column_name: string }>(
        `SELECT column_name
         FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'reminder_schedules'
         ORDER BY column_name`,
      );
      expect(schedCols.rows.map((c) => c.column_name)).toEqual([
        'active',
        'created_at',
        'id',
        'kind',
        'local_date',
        'local_time',
        'message',
        'recipient_email',
        'timezone',
        'user_id',
      ]);

      const daily = await pool.query<{ id: string }>(
        `INSERT INTO reminder_schedules (user_id, kind, local_date, local_time, timezone, recipient_email, message)
         VALUES ($1, 'DAILY', NULL, '09:00', 'UTC', 'rem@example.com', 'Review notes')
         RETURNING id`,
        [userId],
      );
      const scheduleId = daily.rows[0]!.id;

      await expect(
        pool.query(
          `INSERT INTO reminder_schedules (user_id, kind, local_date, local_time, timezone, recipient_email, message)
           VALUES ($1, 'DAILY', '2026-11-28', '09:00', 'UTC', 'rem@example.com', 'Bad daily')`,
          [userId],
        ),
      ).rejects.toThrow();
      await expect(
        pool.query(
          `INSERT INTO reminder_schedules (user_id, kind, local_date, local_time, timezone, recipient_email, message)
           VALUES ($1, 'ONE_OFF', NULL, '09:00', 'UTC', 'rem@example.com', 'Bad one-off')`,
          [userId],
        ),
      ).rejects.toThrow();

      await expect(
        pool.query(
          `INSERT INTO reminder_schedules (user_id, kind, local_date, local_time, timezone, recipient_email, message)
           VALUES ($1, 'DAILY', NULL, '09:00', 'UTC', 'rem@example.com', '   ')`,
          [userId],
        ),
      ).rejects.toThrow();
      await expect(
        pool.query(
          `INSERT INTO reminder_schedules (user_id, kind, local_date, local_time, timezone, recipient_email, message)
           VALUES ($1, 'DAILY', NULL, '09:00', 'UTC', 'rem@example.com', $2)`,
          [userId, 'a'.repeat(101)],
        ),
      ).rejects.toThrow();

      const queueCols = await pool.query<{ column_name: string }>(
        `SELECT column_name
         FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'scheduled_reminders'
         ORDER BY column_name`,
      );
      expect(queueCols.rows.map((c) => c.column_name)).toEqual([
        'attempts',
        'created_at',
        'due_at',
        'id',
        'idempotency_key',
        'last_error',
        'lease_expires_at',
        'next_attempt_at',
        'schedule_id',
        'state',
        'student_notified_at',
        'user_id',
      ]);

      const key = `reminder:${scheduleId}:2026-11-28T09:00:00.000Z`;
      const firstRow = await pool.query<{ id: string }>(
        `INSERT INTO scheduled_reminders (user_id, schedule_id, due_at, state, next_attempt_at, idempotency_key)
         VALUES ($1, $2, '2026-11-28T09:00:00.000Z', 'SCHEDULED', '2026-11-28T09:00:00.000Z', $3)
         ON CONFLICT (idempotency_key) DO NOTHING
         RETURNING id`,
        [userId, scheduleId, key],
      );
      expect(firstRow.rows).toHaveLength(1);

      const dupRow = await pool.query<{ id: string }>(
        `INSERT INTO scheduled_reminders (user_id, schedule_id, due_at, state, next_attempt_at, idempotency_key)
         VALUES ($1, $2, '2026-11-28T09:00:00.000Z', 'SCHEDULED', '2026-11-28T09:00:00.000Z', $3)
         ON CONFLICT (idempotency_key) DO NOTHING
         RETURNING id`,
        [userId, scheduleId, key],
      );
      expect(dupRow.rows).toHaveLength(0);

      await expect(
        pool.query(
          `INSERT INTO scheduled_reminders (user_id, schedule_id, due_at, state, next_attempt_at, idempotency_key)
           VALUES ($1, $2, '2026-11-29T09:00:00.000Z', 'UNKNOWN', '2026-11-29T09:00:00.000Z', 'k-bad')`,
          [userId, scheduleId],
        ),
      ).rejects.toThrow();

      const alertCols = await pool.query<{ column_name: string }>(
        `SELECT column_name
         FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'system_alerts'
         ORDER BY column_name`,
      );
      expect(alertCols.rows.map((c) => c.column_name)).toEqual([
        'created_at',
        'detail',
        'id',
        'kind',
      ]);

      const alert = await pool.query<{ id: string }>(
        `INSERT INTO system_alerts (kind, detail) VALUES ('REMINDER_FAILED_PERMANENT', 'test') RETURNING id`,
      );
      expect(alert.rows).toHaveLength(1);
    });
  });
});
