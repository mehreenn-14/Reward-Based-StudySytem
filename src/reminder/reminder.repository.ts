import type { Pool, QueryResult, QueryResultRow } from 'pg';
import type { Tx } from '../shared/types.js';
import type { ReminderKind } from './reminder.interface.js';
import { normalizeLocalTimeFromDb } from './reminder.time.js';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

interface Queryable {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<R>>;
}

export interface ReminderScheduleRecord {
  id: string;
  userId: string;
  kind: ReminderKind;
  localDate: string | null;
  localTime: string;
  timezone: string;
  recipientEmail: string;
  message: string;
  active: boolean;
  nextDueAt: Date | null;
  createdAt: Date;
}

export interface ClaimedReminderRecord {
  id: string;
  userId: string;
  scheduleId: string;
  dueAt: Date;
  attempts: number;
  idempotencyKey: string;
  scheduleKind: ReminderKind;
  localTime: string;
  timezone: string;
  recipientEmail: string;
  message: string;
  scheduleActive: boolean;
}

export interface FailureNoticeRecord {
  id: string;
  scheduleId: string;
  message: string;
  dueAt: Date;
  lastError: string | null;
}

export interface SystemAlertRecord {
  id: string;
  kind: string;
  detail: string;
  createdAt: Date;
}

export interface ScheduledRowSummary {
  id: string;
  dueAt: Date;
  idempotencyKey: string;
}

interface RawScheduleRow {
  id: string;
  user_id: string;
  kind: ReminderKind;
  local_date: string | null;
  local_time: string;
  timezone: string;
  recipient_email: string;
  message: string;
  active: boolean;
  next_due_at?: Date | null;
  created_at: Date;
}

interface RawClaimedRow {
  id: string;
  user_id: string;
  schedule_id: string;
  due_at: Date;
  attempts: number;
  idempotency_key: string;
  schedule_kind: ReminderKind;
  local_time: string;
  timezone: string;
  recipient_email: string;
  message: string;
  schedule_active: boolean;
}

interface RawNoticeRow {
  id: string;
  schedule_id: string;
  message: string;
  due_at: Date;
  last_error: string | null;
}

interface RawAlertRow {
  id: string;
  kind: string;
  detail: string;
  created_at: Date;
}

function mapScheduleRow(row: RawScheduleRow): ReminderScheduleRecord {
  return {
    id: row.id,
    userId: row.user_id,
    kind: row.kind,
    localDate: row.local_date,
    localTime: normalizeLocalTimeFromDb(row.local_time),
    timezone: row.timezone,
    recipientEmail: row.recipient_email,
    message: row.message,
    active: row.active,
    nextDueAt: row.next_due_at ?? null,
    createdAt: row.created_at,
  };
}

function mapClaimedRow(row: RawClaimedRow): ClaimedReminderRecord {
  return {
    id: row.id,
    userId: row.user_id,
    scheduleId: row.schedule_id,
    dueAt: row.due_at,
    attempts: row.attempts,
    idempotencyKey: row.idempotency_key,
    scheduleKind: row.schedule_kind,
    localTime: normalizeLocalTimeFromDb(row.local_time),
    timezone: row.timezone,
    recipientEmail: row.recipient_email,
    message: row.message,
    scheduleActive: row.schedule_active,
  };
}

/**
 * Private Data Access Layer for ReminderService (ADR-001, ADR-005).
 * Owns reminder_schedules, scheduled_reminders, and system_alerts exclusively.
 * All business time comparisons receive `now` as a query parameter (never SQL now()).
 */
export class ReminderRepository {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async lockUserForScheduleCreate(tx: Tx, userId: string): Promise<void> {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
      `reminder_schedule:${userId}`,
    ]);
  }

  async countSchedulesByUser(tx: Tx, userId: string): Promise<number> {
    const res = await tx.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count
       FROM reminder_schedules
       WHERE user_id = $1`,
      [userId],
    );
    return res.rows[0]?.count ?? 0;
  }

  async insertSchedule(
    tx: Tx,
    input: {
      userId: string;
      kind: ReminderKind;
      localDate: string | null;
      localTime: string;
      timezone: string;
      recipientEmail: string;
      message: string;
      createdAt: Date;
    },
  ): Promise<ReminderScheduleRecord> {
    const res = await tx.query<RawScheduleRow>(
      `INSERT INTO reminder_schedules (
         user_id, kind, local_date, local_time, timezone, recipient_email, message, active, created_at
       )
       VALUES ($1, $2, $3, $4::time, $5, $6, $7, true, $8)
       RETURNING
         id,
         user_id,
         kind,
         local_date::text AS local_date,
         local_time::text AS local_time,
         timezone,
         recipient_email,
         message,
         active,
         created_at`,
      [
        input.userId,
        input.kind,
        input.localDate,
        input.localTime,
        input.timezone,
        input.recipientEmail,
        input.message,
        input.createdAt,
      ],
    );
    const row = res.rows[0];
    if (!row) {
      throw new Error('Failed to insert reminder schedule');
    }
    return mapScheduleRow(row);
  }

  async listSchedulesByUser(userId: string): Promise<ReminderScheduleRecord[]> {
    const res = await this.pool.query<RawScheduleRow>(
      `SELECT
         rs.id,
         rs.user_id,
         rs.kind,
         rs.local_date::text AS local_date,
         rs.local_time::text AS local_time,
         rs.timezone,
         rs.recipient_email,
         rs.message,
         rs.active,
         rs.created_at,
         (
           SELECT MIN(sr.due_at)
           FROM scheduled_reminders sr
           WHERE sr.schedule_id = rs.id
             AND sr.state IN ('SCHEDULED', 'SENDING')
         ) AS next_due_at
       FROM reminder_schedules rs
       WHERE rs.user_id = $1
       ORDER BY rs.created_at DESC, rs.id DESC`,
      [userId],
    );
    return res.rows.map(mapScheduleRow);
  }

  async deleteScheduleByOwner(tx: Tx, userId: string, scheduleId: string): Promise<boolean> {
    if (!isValidUuid(scheduleId)) {
      return false;
    }
    const res = await tx.query<{ id: string }>(
      `DELETE FROM reminder_schedules
       WHERE id = $1
         AND user_id = $2
       RETURNING id`,
      [scheduleId, userId],
    );
    return res.rows.length > 0;
  }

  async insertScheduledReminderIfAbsent(
    tx: Tx,
    input: {
      userId: string;
      scheduleId: string;
      dueAt: Date;
      nextAttemptAt: Date;
      idempotencyKey: string;
      createdAt: Date;
    },
  ): Promise<boolean> {
    const res = await tx.query<{ id: string }>(
      `INSERT INTO scheduled_reminders (
         user_id, schedule_id, due_at, state, attempts, next_attempt_at, idempotency_key, created_at
       )
       VALUES ($1, $2, $3, 'SCHEDULED', 0, $4, $5, $6)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING id`,
      [
        input.userId,
        input.scheduleId,
        input.dueAt,
        input.nextAttemptAt,
        input.idempotencyKey,
        input.createdAt,
      ],
    );
    return res.rows.length > 0;
  }

  async findActiveDailySchedulesMissingOpenRow(tx: Tx): Promise<ReminderScheduleRecord[]> {
    const res = await tx.query<RawScheduleRow>(
      `SELECT
         rs.id,
         rs.user_id,
         rs.kind,
         rs.local_date::text AS local_date,
         rs.local_time::text AS local_time,
         rs.timezone,
         rs.recipient_email,
         rs.message,
         rs.active,
         rs.created_at
       FROM reminder_schedules rs
       WHERE rs.active = true
         AND rs.kind = 'DAILY'
         AND NOT EXISTS (
           SELECT 1
           FROM scheduled_reminders sr
           WHERE sr.schedule_id = rs.id
             AND sr.state IN ('SCHEDULED', 'SENDING')
         )
       ORDER BY rs.id ASC`,
    );
    return res.rows.map(mapScheduleRow);
  }

  async reapExpiredLeases(tx: Tx, now: Date): Promise<number> {
    const res = await tx.query(
      `UPDATE scheduled_reminders
       SET state = 'SCHEDULED',
           lease_expires_at = NULL
       WHERE state = 'SENDING'
         AND lease_expires_at <= $1`,
      [now],
    );
    return res.rowCount ?? 0;
  }

  async selectDueScheduledForUpdate(
    tx: Tx,
    now: Date,
    limit: number,
  ): Promise<ClaimedReminderRecord[]> {
    const res = await tx.query<RawClaimedRow>(
      `SELECT
         sr.id,
         sr.user_id,
         sr.schedule_id,
         sr.due_at,
         sr.attempts,
         sr.idempotency_key,
         rs.kind AS schedule_kind,
         rs.local_time::text AS local_time,
         rs.timezone,
         rs.recipient_email,
         rs.message,
         rs.active AS schedule_active
       FROM scheduled_reminders sr
       JOIN reminder_schedules rs ON rs.id = sr.schedule_id
       WHERE sr.state = 'SCHEDULED'
         AND sr.next_attempt_at <= $1
       ORDER BY sr.next_attempt_at ASC, sr.id ASC
       LIMIT $2
       FOR UPDATE OF sr SKIP LOCKED`,
      [now, limit],
    );
    return res.rows.map(mapClaimedRow);
  }

  async markExpired(tx: Tx, reminderId: string): Promise<boolean> {
    const res = await tx.query<{ id: string }>(
      `UPDATE scheduled_reminders
       SET state = 'EXPIRED',
           lease_expires_at = NULL
       WHERE id = $1
         AND state = 'SCHEDULED'
       RETURNING id`,
      [reminderId],
    );
    return res.rows.length > 0;
  }

  async markSending(tx: Tx, reminderIds: readonly string[], leaseExpiresAt: Date): Promise<void> {
    if (reminderIds.length === 0) {
      return;
    }
    await tx.query(
      `UPDATE scheduled_reminders
       SET state = 'SENDING',
           lease_expires_at = $2
       WHERE id = ANY($1::uuid[])
         AND state = 'SCHEDULED'`,
      [reminderIds, leaseExpiresAt],
    );
  }

  async markSent(tx: Tx, reminderId: string): Promise<boolean> {
    const res = await tx.query<{ id: string }>(
      `UPDATE scheduled_reminders
       SET state = 'SENT',
           lease_expires_at = NULL,
           last_error = NULL
       WHERE id = $1
         AND state = 'SENDING'
       RETURNING id`,
      [reminderId],
    );
    return res.rows.length > 0;
  }

  async markRetryScheduled(
    tx: Tx,
    reminderId: string,
    attempts: number,
    nextAttemptAt: Date,
    lastError: string,
  ): Promise<boolean> {
    const res = await tx.query<{ id: string }>(
      `UPDATE scheduled_reminders
       SET state = 'SCHEDULED',
           attempts = $2,
           next_attempt_at = $3,
           lease_expires_at = NULL,
           last_error = $4
       WHERE id = $1
         AND state = 'SENDING'
       RETURNING id`,
      [reminderId, attempts, nextAttemptAt, lastError],
    );
    return res.rows.length > 0;
  }

  async markFailedPermanent(
    tx: Tx,
    reminderId: string,
    attempts: number,
    lastError: string,
  ): Promise<boolean> {
    const res = await tx.query<{ id: string }>(
      `UPDATE scheduled_reminders
       SET state = 'FAILED_PERMANENT',
           attempts = $2,
           lease_expires_at = NULL,
           last_error = $3
       WHERE id = $1
         AND state = 'SENDING'
       RETURNING id`,
      [reminderId, attempts, lastError],
    );
    return res.rows.length > 0;
  }

  async deactivateSchedule(tx: Tx, scheduleId: string): Promise<void> {
    await tx.query(
      `UPDATE reminder_schedules
       SET active = false
       WHERE id = $1`,
      [scheduleId],
    );
  }

  async consumeUnnotifiedFailures(
    tx: Tx,
    userId: string,
    notifiedAt: Date,
  ): Promise<FailureNoticeRecord[]> {
    const res = await tx.query<RawNoticeRow>(
      `WITH updated AS (
         UPDATE scheduled_reminders sr
         SET student_notified_at = $2
         WHERE sr.user_id = $1
           AND sr.state = 'FAILED_PERMANENT'
           AND sr.student_notified_at IS NULL
         RETURNING sr.id, sr.schedule_id, sr.due_at, sr.last_error
       )
       SELECT u.id, u.schedule_id, rs.message, u.due_at, u.last_error
       FROM updated u
       JOIN reminder_schedules rs ON rs.id = u.schedule_id
       ORDER BY u.due_at DESC, u.id DESC`,
      [userId, notifiedAt],
    );
    return res.rows.map((row) => ({
      id: row.id,
      scheduleId: row.schedule_id,
      message: row.message,
      dueAt: row.due_at,
      lastError: row.last_error,
    }));
  }

  async updateUserSchedulesTimezone(
    tx: Tx,
    userId: string,
    newTimezone: string,
  ): Promise<ReminderScheduleRecord[]> {
    const res = await tx.query<RawScheduleRow>(
      `UPDATE reminder_schedules
       SET timezone = $2
       WHERE user_id = $1
       RETURNING
         id,
         user_id,
         kind,
         local_date::text AS local_date,
         local_time::text AS local_time,
         timezone,
         recipient_email,
         message,
         active,
         created_at`,
      [userId, newTimezone],
    );
    return res.rows.map(mapScheduleRow);
  }

  async findScheduledRowsForScheduleForUpdate(
    tx: Tx,
    scheduleId: string,
  ): Promise<ScheduledRowSummary[]> {
    const res = await tx.query<{ id: string; due_at: Date; idempotency_key: string }>(
      `SELECT id, due_at, idempotency_key
       FROM scheduled_reminders
       WHERE schedule_id = $1
         AND state = 'SCHEDULED'
       ORDER BY due_at ASC, id ASC
       FOR UPDATE`,
      [scheduleId],
    );
    return res.rows.map((row) => ({
      id: row.id,
      dueAt: row.due_at,
      idempotencyKey: row.idempotency_key,
    }));
  }

  async existsByIdempotencyKeyExcluding(
    tx: Tx,
    idempotencyKey: string,
    excludeId: string,
  ): Promise<boolean> {
    const res = await tx.query<{ exists: number }>(
      `SELECT 1 AS exists
       FROM scheduled_reminders
       WHERE idempotency_key = $1
         AND id <> $2
       LIMIT 1`,
      [idempotencyKey, excludeId],
    );
    return res.rows.length > 0;
  }

  async updateScheduledRowTiming(
    tx: Tx,
    reminderId: string,
    dueAt: Date,
    nextAttemptAt: Date,
    idempotencyKey: string,
  ): Promise<void> {
    await tx.query(
      `UPDATE scheduled_reminders
       SET due_at = $2,
           next_attempt_at = $3,
           idempotency_key = $4
       WHERE id = $1
         AND state = 'SCHEDULED'`,
      [reminderId, dueAt, nextAttemptAt, idempotencyKey],
    );
  }

  async insertAlert(
    queryable: Queryable | null,
    kind: string,
    detail: string,
    createdAt: Date,
  ): Promise<SystemAlertRecord> {
    const runner: Queryable = queryable ?? this.pool;
    const res = await runner.query<RawAlertRow>(
      `INSERT INTO system_alerts (kind, detail, created_at)
       VALUES ($1, $2, $3)
       RETURNING id, kind, detail, created_at`,
      [kind, detail, createdAt],
    );
    const row = res.rows[0];
    if (!row) {
      throw new Error('Failed to insert system alert');
    }
    return {
      id: row.id,
      kind: row.kind,
      detail: row.detail,
      createdAt: row.created_at,
    };
  }

  async listAlerts(limit: number): Promise<SystemAlertRecord[]> {
    const res = await this.pool.query<RawAlertRow>(
      `SELECT id, kind, detail, created_at
       FROM system_alerts
       ORDER BY created_at DESC, id DESC
       LIMIT $1`,
      [limit],
    );
    return res.rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      detail: row.detail,
      createdAt: row.created_at,
    }));
  }

  async requeueReminder(tx: Tx, reminderId: string, now: Date): Promise<boolean> {
    if (!isValidUuid(reminderId)) {
      return false;
    }
    const res = await tx.query<{ id: string }>(
      `UPDATE scheduled_reminders
       SET state = 'SCHEDULED',
           attempts = 0,
           due_at = $2,
           next_attempt_at = $2,
           lease_expires_at = NULL,
           last_error = NULL,
           student_notified_at = NULL
       WHERE id = $1
         AND state IN ('FAILED_PERMANENT', 'EXPIRED')
       RETURNING id`,
      [reminderId, now],
    );
    return res.rows.length > 0;
  }

  /**
   * Deletes all scheduled_reminders and reminder_schedules (including recipient_email copies)
   * for the Student inside UserService's account-deletion transaction (AC-024, ADR-001, ADR-005).
   * Deletes child rows before parent rows. Never touches system_alerts.
   */
  async deleteAllByUserId(tx: Tx, userId: string): Promise<void> {
    await tx.query(`DELETE FROM scheduled_reminders WHERE user_id = $1`, [userId]);
    await tx.query(`DELETE FROM reminder_schedules WHERE user_id = $1`, [userId]);
  }
}
