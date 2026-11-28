import type { Pool } from 'pg';
import type { Tx } from '../shared/types.js';
import {
  OpenChallengeExistsError,
  StudentNotFoundError,
} from './challenge.errors.js';
import type { ChallengeState } from './challenge.time.js';

export interface ChallengeRecord {
  id: string;
  senderId: string;
  recipientId: string;
  wager: number;
  deadline: Date;
  state: ChallengeState;
  acceptedAt: Date | null;
  winnerId: string | null;
  createdAt: Date;
}

interface RawChallengeRow {
  id: string;
  sender_id: string;
  recipient_id: string;
  wager: number;
  deadline: Date;
  state: ChallengeState;
  accepted_at: Date | null;
  winner_id: string | null;
  created_at: Date;
}

const CHALLENGE_COLUMNS = `
  id,
  sender_id,
  recipient_id,
  wager,
  deadline,
  state,
  accepted_at,
  winner_id,
  created_at
`;

function mapChallengeRow(row: RawChallengeRow): ChallengeRecord {
  return {
    id: row.id,
    senderId: row.sender_id,
    recipientId: row.recipient_id,
    wager: row.wager,
    deadline: row.deadline,
    state: row.state,
    acceptedAt: row.accepted_at,
    winnerId: row.winner_id,
    createdAt: row.created_at,
  };
}

function getPgError(err: unknown): { code?: unknown; constraint?: unknown } {
  if (typeof err !== 'object' || err === null) {
    return {};
  }
  return err as { code?: unknown; constraint?: unknown };
}

/**
 * Data Access Layer for ChallengeService (owns `challenges` exclusively; ADR-001).
 */
export class ChallengeRepository {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  /**
   * Lazily expires any past-deadline PENDING challenges between this pair before inserting a new one
   * so an unanswered stale request does not block a fresh challenge (S14a Gate 1).
   */
  async expireStalePendingForPair(
    tx: Tx,
    senderId: string,
    recipientId: string,
    now: Date,
  ): Promise<void> {
    await tx.query(
      `UPDATE challenges
       SET state = 'EXPIRED'
       WHERE low_id = LEAST($1::uuid, $2::uuid)
         AND high_id = GREATEST($1::uuid, $2::uuid)
         AND state = 'PENDING'
         AND deadline <= $3`,
      [senderId, recipientId, now],
    );
  }

  async insertPendingChallenge(
    tx: Tx,
    params: {
      senderId: string;
      recipientId: string;
      wager: number;
      deadline: Date;
      createdAt: Date;
    },
  ): Promise<ChallengeRecord> {
    try {
      const result = await tx.query<RawChallengeRow>(
        `INSERT INTO challenges (sender_id, recipient_id, wager, deadline, state, created_at)
         VALUES ($1, $2, $3, $4, 'PENDING', $5)
         RETURNING ${CHALLENGE_COLUMNS}`,
        [params.senderId, params.recipientId, params.wager, params.deadline, params.createdAt],
      );
      const row = result.rows[0];
      if (!row) {
        throw new Error('Failed to insert challenge');
      }
      return mapChallengeRow(row);
    } catch (err) {
      const pgErr = getPgError(err);
      // BR-018: partial unique index enforces at most one open challenge per pair, even concurrently.
      if (pgErr.code === '23505' && pgErr.constraint === 'challenges_one_open_per_pair_idx') {
        throw new OpenChallengeExistsError();
      }
      if (pgErr.code === '23503') {
        throw new StudentNotFoundError();
      }
      throw err;
    }
  }

  async findById(tx: Tx, challengeId: string): Promise<ChallengeRecord | null> {
    const result = await tx.query<RawChallengeRow>(
      `SELECT ${CHALLENGE_COLUMNS}
       FROM challenges
       WHERE id = $1`,
      [challengeId],
    );
    const row = result.rows[0];
    return row ? mapChallengeRow(row) : null;
  }

  /**
   * Locks the challenge row FOR UPDATE to serialise concurrent accepts before touching wallets.
   */
  async findByIdForUpdate(tx: Tx, challengeId: string): Promise<ChallengeRecord | null> {
    const result = await tx.query<RawChallengeRow>(
      `SELECT ${CHALLENGE_COLUMNS}
       FROM challenges
       WHERE id = $1
       FOR UPDATE`,
      [challengeId],
    );
    const row = result.rows[0];
    return row ? mapChallengeRow(row) : null;
  }

  async markRejected(
    tx: Tx,
    challengeId: string,
    recipientId: string,
  ): Promise<ChallengeRecord | null> {
    const result = await tx.query<RawChallengeRow>(
      `UPDATE challenges
       SET state = 'REJECTED'
       WHERE id = $1
         AND recipient_id = $2
         AND state = 'PENDING'
       RETURNING ${CHALLENGE_COLUMNS}`,
      [challengeId, recipientId],
    );
    const row = result.rows[0];
    return row ? mapChallengeRow(row) : null;
  }

  async markCancelled(
    tx: Tx,
    challengeId: string,
    senderId: string,
  ): Promise<ChallengeRecord | null> {
    const result = await tx.query<RawChallengeRow>(
      `UPDATE challenges
       SET state = 'CANCELLED'
       WHERE id = $1
         AND sender_id = $2
         AND state = 'PENDING'
       RETURNING ${CHALLENGE_COLUMNS}`,
      [challengeId, senderId],
    );
    const row = result.rows[0];
    return row ? mapChallengeRow(row) : null;
  }

  /**
   * Authoritative final guard on accept (ADR-002):
   * Zero rows aborts the transaction and rolls back the escrow hold.
   */
  async markAcceptedIfPendingAndBeforeDeadline(
    tx: Tx,
    params: { challengeId: string; recipientId: string; acceptedAt: Date },
  ): Promise<ChallengeRecord | null> {
    const result = await tx.query<RawChallengeRow>(
      `UPDATE challenges
       SET state = 'ACCEPTED',
           accepted_at = $2
       WHERE id = $1
         AND state = 'PENDING'
         AND deadline > $2
         AND recipient_id = $3
       RETURNING ${CHALLENGE_COLUMNS}`,
      [params.challengeId, params.acceptedAt, params.recipientId],
    );
    const row = result.rows[0];
    return row ? mapChallengeRow(row) : null;
  }

  async findForUser(userId: string, limit: number): Promise<ChallengeRecord[]> {
    const result = await this.pool.query<RawChallengeRow>(
      `SELECT ${CHALLENGE_COLUMNS}
       FROM challenges
       WHERE sender_id = $1 OR recipient_id = $1
       ORDER BY created_at DESC, id DESC
       LIMIT $2`,
      [userId, limit],
    );
    return result.rows.map(mapChallengeRow);
  }

  /**
   * Expires all PENDING challenges whose deadline has passed (ADR-003 step 1).
   * Makes zero balance changes.
   */
  async expireDuePending(now: Date): Promise<number> {
    const result = await this.pool.query(
      `UPDATE challenges
       SET state = 'EXPIRED'
       WHERE state = 'PENDING'
         AND deadline <= $1`,
      [now],
    );
    return result.rowCount ?? 0;
  }

  /**
   * Lists IDs of ACCEPTED challenges whose deadline has passed for per-challenge settlement (ADR-003).
   */
  async findDueAcceptedIds(now: Date): Promise<string[]> {
    const result = await this.pool.query<{ id: string }>(
      `SELECT id
       FROM challenges
       WHERE state = 'ACCEPTED'
         AND deadline <= $1
       ORDER BY deadline ASC, id ASC`,
      [now],
    );
    return result.rows.map((r) => r.id);
  }

  /**
   * Conditional update to RESOLVED (ADR-002). Zero rows rolls back the settlement transaction.
   */
  async markResolvedIfAccepted(
    tx: Tx,
    challengeId: string,
    winnerId: string | null,
  ): Promise<ChallengeRecord | null> {
    const result = await tx.query<RawChallengeRow>(
      `UPDATE challenges
       SET state = 'RESOLVED',
           winner_id = $2
       WHERE id = $1
         AND state = 'ACCEPTED'
       RETURNING ${CHALLENGE_COLUMNS}`,
      [challengeId, winnerId],
    );
    const row = result.rows[0];
    return row ? mapChallengeRow(row) : null;
  }
}
