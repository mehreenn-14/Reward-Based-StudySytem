import type { Pool } from 'pg';
import type { Tx } from '../shared/types.js';
import { SessionAlreadyOpenError } from './study.errors.js';
import type { MinimumHistoryEntry } from './study.streak.js';
import type { SegmentPiece, StudySessionState } from './study.timer.js';

export interface StudyPaymentRecord {
  id: string;
  sessionId: string;
  userId: string;
  localDate: string;
  eventNo: number;
  dayMinutesTotal: number;
  coinsPaid: number;
  pointsPaid: number;
}

interface RawPaymentRow {
  id: string;
  session_id: string;
  user_id: string;
  local_date: string;
  event_no: number;
  day_minutes_total: number;
  coins_paid: number;
  points_paid: number;
}

function mapPaymentRow(row: RawPaymentRow): StudyPaymentRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    userId: row.user_id,
    localDate: row.local_date,
    eventNo: row.event_no,
    dayMinutesTotal: row.day_minutes_total,
    coinsPaid: row.coins_paid,
    pointsPaid: row.points_paid,
  };
}

export interface StudySessionRecord {
  id: string;
  userId: string;
  state: StudySessionState;
  timezone: string;
  startedAt: Date;
  lastHeartbeatAt: Date;
  confirmedUntil: Date | null;
  stoppedAt: Date | null;
}

export interface StudySegmentRecord {
  id: string;
  sessionId: string;
  userId: string;
  localDate: string;
  startedAt: Date;
  endedAt: Date | null;
  minutes: number | null;
}

export interface TimedOutCandidateRecord {
  session: StudySessionRecord;
  openSegmentId: string;
  openSegmentStartedAt: Date;
}

interface RawSessionRow {
  id: string;
  user_id: string;
  state: StudySessionState;
  timezone: string;
  started_at: Date;
  last_heartbeat_at: Date;
  confirmed_until: Date | null;
  stopped_at: Date | null;
}

interface RawSegmentRow {
  id: string;
  session_id: string;
  user_id: string;
  local_date: string;
  started_at: Date;
  ended_at: Date | null;
  minutes: number | null;
}

interface RawTimedOutRow extends RawSessionRow {
  open_segment_id: string;
  open_segment_started_at: Date;
}

function mapSessionRow(row: RawSessionRow): StudySessionRecord {
  return {
    id: row.id,
    userId: row.user_id,
    state: row.state,
    timezone: row.timezone,
    startedAt: row.started_at,
    lastHeartbeatAt: row.last_heartbeat_at,
    confirmedUntil: row.confirmed_until,
    stoppedAt: row.stopped_at,
  };
}

function mapSegmentRow(row: RawSegmentRow): StudySegmentRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    userId: row.user_id,
    localDate: row.local_date,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    minutes: row.minutes,
  };
}

const SESSION_COLUMNS = `
  id,
  user_id,
  state,
  timezone,
  started_at,
  last_heartbeat_at,
  confirmed_until,
  stopped_at
`;

// Select DATE via to_char so pg never shifts calendar dates into host local time.
const SEGMENT_COLUMNS = `
  id,
  session_id,
  user_id,
  to_char(local_date, 'YYYY-MM-DD') AS local_date,
  started_at,
  ended_at,
  minutes
`;

function isUniqueViolation(err: unknown, indexName: string): boolean {
  if (typeof err !== 'object' || err === null) {
    return false;
  }
  const pgErr = err as { code?: unknown; constraint?: unknown };
  return pgErr.code === '23505' && pgErr.constraint === indexName;
}

/**
 * Data Access Layer for StudyService (owns study_sessions and study_segments exclusively; ADR-001, ADR-003).
 */
export class StudyRepository {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  /**
   * Per-user transaction-scoped advisory lock (ADR-003, AGENTS.md §5).
   * Prevents concurrent requests or scheduler finalisation from racing for the same Student.
   */
  async acquireUserLock(tx: Tx, userId: string): Promise<void> {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [userId]);
  }

  async findOpenSessionForUserForUpdate(
    tx: Tx,
    userId: string,
  ): Promise<StudySessionRecord | null> {
    const result = await tx.query<RawSessionRow>(
      `SELECT ${SESSION_COLUMNS}
       FROM study_sessions
       WHERE user_id = $1
         AND state IN ('ACTIVE', 'PAUSED')
       FOR UPDATE`,
      [userId],
    );
    const row = result.rows[0];
    return row ? mapSessionRow(row) : null;
  }

  async findSegmentsBySessionId(tx: Tx, sessionId: string): Promise<StudySegmentRecord[]> {
    const result = await tx.query<RawSegmentRow>(
      `SELECT ${SEGMENT_COLUMNS}
       FROM study_segments
       WHERE session_id = $1
       ORDER BY started_at ASC, id ASC`,
      [sessionId],
    );
    return result.rows.map(mapSegmentRow);
  }

  async sumTodayMinutes(tx: Tx, userId: string, localDate: string): Promise<number> {
    const result = await tx.query<{ total: number }>(
      `SELECT COALESCE(SUM(minutes), 0)::int AS total
       FROM study_segments
       WHERE user_id = $1
         AND local_date = $2::date
         AND minutes IS NOT NULL`,
      [userId, localDate],
    );
    return result.rows[0]?.total ?? 0;
  }

  async createActiveSession(
    tx: Tx,
    params: { userId: string; timezone: string; now: Date },
  ): Promise<StudySessionRecord> {
    try {
      const result = await tx.query<RawSessionRow>(
        `INSERT INTO study_sessions (user_id, state, timezone, started_at, last_heartbeat_at)
         VALUES ($1, 'ACTIVE', $2, $3, $3)
         RETURNING ${SESSION_COLUMNS}`,
        [params.userId, params.timezone, params.now],
      );
      const row = result.rows[0];
      if (!row) {
        throw new Error('Failed to create study session');
      }
      return mapSessionRow(row);
    } catch (err) {
      if (isUniqueViolation(err, 'study_sessions_one_open_per_user_idx')) {
        throw new SessionAlreadyOpenError();
      }
      throw err;
    }
  }

  async insertOpenSegment(
    tx: Tx,
    params: { sessionId: string; userId: string; localDate: string; startedAt: Date },
  ): Promise<StudySegmentRecord> {
    const result = await tx.query<RawSegmentRow>(
      `INSERT INTO study_segments (session_id, user_id, local_date, started_at)
       VALUES ($1, $2, $3::date, $4)
       RETURNING ${SEGMENT_COLUMNS}`,
      [params.sessionId, params.userId, params.localDate, params.startedAt],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error('Failed to create open study segment');
    }
    return mapSegmentRow(row);
  }

  /**
   * Closes an open segment using pre-split local-midnight pieces (BR-015, AC-022).
   * Updates the open row with the first piece and inserts any additional midnight-split pieces.
   */
  async closeOpenSegmentWithPieces(
    tx: Tx,
    params: {
      openSegmentId: string;
      sessionId: string;
      userId: string;
      pieces: readonly SegmentPiece[];
    },
  ): Promise<void> {
    const [first, ...rest] = params.pieces;
    if (!first) {
      return;
    }

    const updated = await tx.query(
      `UPDATE study_segments
       SET local_date = $1::date,
           ended_at = $2,
           minutes = $3
       WHERE id = $4
         AND ended_at IS NULL`,
      [first.localDate, first.endedAt, first.minutes, params.openSegmentId],
    );
    if (updated.rowCount !== 1) {
      throw new Error('Expected one open study segment to close');
    }

    for (const piece of rest) {
      await tx.query(
        `INSERT INTO study_segments (session_id, user_id, local_date, started_at, ended_at, minutes)
         VALUES ($1, $2, $3::date, $4, $5, $6)`,
        [
          params.sessionId,
          params.userId,
          piece.localDate,
          piece.startedAt,
          piece.endedAt,
          piece.minutes,
        ],
      );
    }
  }

  async markSessionPaused(
    tx: Tx,
    sessionId: string,
    timezone: string,
  ): Promise<StudySessionRecord> {
    const result = await tx.query<RawSessionRow>(
      `UPDATE study_sessions
       SET state = 'PAUSED',
           timezone = $2
       WHERE id = $1
       RETURNING ${SESSION_COLUMNS}`,
      [sessionId, timezone],
    );
    return mapSessionRow(result.rows[0]!);
  }

  async markSessionResumed(
    tx: Tx,
    sessionId: string,
    timezone: string,
    now: Date,
  ): Promise<StudySessionRecord> {
    // Pause/resume resets 180-minute continuity, so confirmed_until is cleared (Gap B).
    const result = await tx.query<RawSessionRow>(
      `UPDATE study_sessions
       SET state = 'ACTIVE',
           timezone = $2,
           last_heartbeat_at = $3,
           confirmed_until = NULL
       WHERE id = $1
       RETURNING ${SESSION_COLUMNS}`,
      [sessionId, timezone, now],
    );
    return mapSessionRow(result.rows[0]!);
  }

  async markSessionClosed(
    tx: Tx,
    sessionId: string,
    state: 'STOPPED' | 'INTERRUPTED',
    stoppedAt: Date | null,
  ): Promise<StudySessionRecord> {
    const result = await tx.query<RawSessionRow>(
      `UPDATE study_sessions
       SET state = $2,
           stopped_at = $3
       WHERE id = $1
       RETURNING ${SESSION_COLUMNS}`,
      [sessionId, state, stoppedAt],
    );
    return mapSessionRow(result.rows[0]!);
  }

  async updateHeartbeat(
    tx: Tx,
    sessionId: string,
    timezone: string,
    now: Date,
  ): Promise<StudySessionRecord> {
    const result = await tx.query<RawSessionRow>(
      `UPDATE study_sessions
       SET last_heartbeat_at = $2,
           timezone = $3
       WHERE id = $1
       RETURNING ${SESSION_COLUMNS}`,
      [sessionId, now, timezone],
    );
    return mapSessionRow(result.rows[0]!);
  }

  async updateConfirmation(
    tx: Tx,
    sessionId: string,
    timezone: string,
    confirmedUntil: Date,
  ): Promise<StudySessionRecord> {
    const result = await tx.query<RawSessionRow>(
      `UPDATE study_sessions
       SET confirmed_until = $2,
           timezone = $3
       WHERE id = $1
       RETURNING ${SESSION_COLUMNS}`,
      [sessionId, confirmedUntil, timezone],
    );
    return mapSessionRow(result.rows[0]!);
  }

  /**
   * Derives a deterministic event_no from the session's persisted closed segments (ADR-002, BR-015).
   * Strictly increases on every distinct close event and stays identical if the same session state
   * is re-evaluated, so repeated requests never mint a new event_no.
   */
  async countClosedSegmentsForSession(tx: Tx, sessionId: string): Promise<number> {
    const result = await tx.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count
       FROM study_segments
       WHERE session_id = $1
         AND ended_at IS NOT NULL`,
      [sessionId],
    );
    return result.rows[0]?.count ?? 0;
  }

  /**
   * Returns the highest cumulative Coins and Points already paid for this Student on a local Day
   * across all sessions (BR-015, ADR-003).
   */
  async getPaidSoFarForDay(
    tx: Tx,
    userId: string,
    localDate: string,
  ): Promise<{ coinsPaid: number; pointsPaid: number }> {
    const result = await tx.query<{ coins_paid: number; points_paid: number }>(
      `SELECT COALESCE(MAX(coins_paid), 0)::int  AS coins_paid,
              COALESCE(MAX(points_paid), 0)::int AS points_paid
       FROM study_payments
       WHERE user_id = $1
         AND local_date = $2::date`,
      [userId, localDate],
    );
    const row = result.rows[0];
    return {
      coinsPaid: row?.coins_paid ?? 0,
      pointsPaid: row?.points_paid ?? 0,
    };
  }

  /**
   * Sums all closed segment minutes for a user on a given local Day.
   * Covers all sessions so midnight-split amounts accumulate correctly (BR-015).
   */
  async sumClosedSegmentMinutesForDay(
    tx: Tx,
    userId: string,
    localDate: string,
  ): Promise<number> {
    const result = await tx.query<{ total: number }>(
      `SELECT COALESCE(SUM(minutes), 0)::int AS total
       FROM study_segments
       WHERE user_id = $1
         AND local_date = $2::date
         AND minutes IS NOT NULL`,
      [userId, localDate],
    );
    return result.rows[0]?.total ?? 0;
  }

  /**
   * Inserts one study_payments row for a single Day within a payment event.
   * Records cumulative Day totals (day_minutes_total, coins_paid, points_paid).
   * UNIQUE(session_id, event_no, local_date) is the idempotency guard (ADR-002, ADR-003).
   */
  async insertPaymentRow(
    tx: Tx,
    params: {
      sessionId: string;
      userId: string;
      localDate: string;
      eventNo: number;
      dayMinutesTotal: number;
      coinsPaid: number;
      pointsPaid: number;
    },
  ): Promise<StudyPaymentRecord | null> {
    const result = await tx.query<RawPaymentRow>(
      `INSERT INTO study_payments
         (session_id, user_id, local_date, event_no, day_minutes_total, coins_paid, points_paid)
       VALUES ($1, $2, $3::date, $4, $5, $6, $7)
       ON CONFLICT (session_id, event_no, local_date) DO NOTHING
       RETURNING
         id, session_id, user_id,
         to_char(local_date, 'YYYY-MM-DD') AS local_date,
         event_no, day_minutes_total, coins_paid, points_paid`,
      [
        params.sessionId,
        params.userId,
        params.localDate,
        params.eventNo,
        params.dayMinutesTotal,
        params.coinsPaid,
        params.pointsPaid,
      ],
    );
    const row = result.rows[0];
    return row ? mapPaymentRow(row) : null;
  }

  async findTimedOutCandidates(cutoffBaseBefore: Date): Promise<TimedOutCandidateRecord[]> {
    const result = await this.pool.query<RawTimedOutRow>(
      `SELECT
         s.id,
         s.user_id,
         s.state,
         s.timezone,
         s.started_at,
         s.last_heartbeat_at,
         s.confirmed_until,
         s.stopped_at,
         seg.id AS open_segment_id,
         seg.started_at AS open_segment_started_at
       FROM study_sessions s
       JOIN study_segments seg
         ON seg.session_id = s.id AND seg.ended_at IS NULL
       WHERE s.state = 'ACTIVE'
         AND COALESCE(s.confirmed_until, seg.started_at) <= $1
       ORDER BY s.user_id ASC, s.id ASC`,
      [cutoffBaseBefore],
    );

    return result.rows.map((row) => ({
      session: mapSessionRow(row),
      openSegmentId: row.open_segment_id,
      openSegmentStartedAt: row.open_segment_started_at,
    }));
  }

  // ── Streak settings (FR-005, BR-021, ADR-003) ──────────────────────────────

  /**
   * Upserts the Student's daily study minimum for a given Day (BR-021).
   * Changing the minimum twice on the same Day keeps only the last value.
   * Earlier rows are never modified — a change applies from the day it is made.
   */
  async upsertStreakMinimum(
    tx: Tx,
    params: { userId: string; minMinutes: number; effectiveFrom: string },
  ): Promise<void> {
    await tx.query(
      `INSERT INTO streak_settings (user_id, min_minutes, effective_from)
       VALUES ($1, $2, $3::date)
       ON CONFLICT (user_id, effective_from)
       DO UPDATE SET min_minutes = EXCLUDED.min_minutes`,
      [params.userId, params.minMinutes, params.effectiveFrom],
    );
  }

  /**
   * Returns the full settings history for a Student, ordered by effective_from ASC.
   * Dates are returned as plain 'YYYY-MM-DD' strings to avoid pg DATE shifting.
   */
  async findStreakSettings(
    tx: Tx,
    userId: string,
  ): Promise<MinimumHistoryEntry[]> {
    const result = await tx.query<{ effective_from: string; min_minutes: number }>(
      `SELECT effective_from::text AS effective_from, min_minutes
       FROM streak_settings
       WHERE user_id = $1
       ORDER BY effective_from ASC`,
      [userId],
    );
    return result.rows.map((row) => ({
      effectiveFrom: row.effective_from,
      minutes: row.min_minutes,
    }));
  }

  /**
   * Returns closed segment totals grouped by local_date, starting from the given date.
   * Used to build the dayTotals map for streak calculation (BR-021).
   * SUM returns bigint in pg which comes as a string — cast to int.
   */
  async sumSegmentMinutesByDay(
    tx: Tx,
    userId: string,
    fromDate: string,
  ): Promise<Map<string, number>> {
    const result = await tx.query<{ local_date: string; minutes: number }>(
      `SELECT local_date::text AS local_date, SUM(minutes)::int AS minutes
       FROM study_segments
       WHERE user_id = $1
         AND minutes IS NOT NULL
         AND local_date >= $2::date
       GROUP BY local_date`,
      [userId, fromDate],
    );
    const map = new Map<string, number>();
    for (const row of result.rows) {
      map.set(row.local_date, row.minutes);
    }
    return map;
  }

  /**
   * Deletes all study data for a Student inside UserService's account-deletion transaction
   * (AC-024, ADR-001, ADR-005).
   */
  async deleteAllByUserId(tx: Tx, userId: string): Promise<void> {
    await tx.query(`DELETE FROM streak_settings WHERE user_id = $1`, [userId]);
    await tx.query(`DELETE FROM study_payments WHERE user_id = $1`, [userId]);
    await tx.query(`DELETE FROM study_segments WHERE user_id = $1`, [userId]);
    await tx.query(`DELETE FROM study_sessions WHERE user_id = $1`, [userId]);
  }
}
