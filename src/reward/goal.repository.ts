import type { Pool, QueryResult, QueryResultRow } from 'pg';
import type { Tx } from '../shared/types.js';

export interface GoalRecord {
  id: string;
  userId: string;
  text: string;
  createdAt: Date;
}

interface RawGoalRow {
  id: string;
  user_id: string;
  text: string;
  created_at: Date;
}

interface Queryable {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<R>>;
}

function mapRow(row: RawGoalRow): GoalRecord {
  return {
    id: row.id,
    userId: row.user_id,
    text: row.text,
    createdAt: row.created_at,
  };
}

const SELECT_COLUMNS = `
  id,
  user_id,
  text,
  created_at
`;

export interface InsertGoalParams {
  userId: string;
  text: string;
}

/**
 * Data Access Layer for RewardService's Long-Term Goals (owns long_term_goals exclusively; ADR-001).
 * Private to src/reward.
 */
export class GoalRepository {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async create(tx: Tx, params: InsertGoalParams): Promise<GoalRecord> {
    const result = await tx.query<RawGoalRow>(
      `INSERT INTO long_term_goals (user_id, text)
       VALUES ($1, $2)
       RETURNING ${SELECT_COLUMNS}`,
      [params.userId, params.text],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error('Failed to create long-term goal');
    }
    return mapRow(row);
  }

  async findAllByUserId(
    userId: string,
    queryable: Queryable = this.pool,
  ): Promise<GoalRecord[]> {
    const result = await queryable.query<RawGoalRow>(
      `SELECT ${SELECT_COLUMNS}
       FROM long_term_goals
       WHERE user_id = $1
       ORDER BY created_at DESC, id DESC`,
      [userId],
    );
    return result.rows.map(mapRow);
  }

  async findByIdForUserForUpdate(
    tx: Tx,
    goalId: string,
    userId: string,
  ): Promise<GoalRecord | null> {
    const result = await tx.query<RawGoalRow>(
      `SELECT ${SELECT_COLUMNS}
       FROM long_term_goals
       WHERE id = $1
         AND user_id = $2
       FOR UPDATE`,
      [goalId, userId],
    );
    const row = result.rows[0];
    return row ? mapRow(row) : null;
  }

  async update(
    tx: Tx,
    goalId: string,
    userId: string,
    text: string,
  ): Promise<GoalRecord | null> {
    const result = await tx.query<RawGoalRow>(
      `UPDATE long_term_goals
       SET text = $1
       WHERE id = $2
         AND user_id = $3
       RETURNING ${SELECT_COLUMNS}`,
      [text, goalId, userId],
    );
    const row = result.rows[0];
    return row ? mapRow(row) : null;
  }

  async delete(tx: Tx, goalId: string, userId: string): Promise<boolean> {
    const result = await tx.query<{ id: string }>(
      `DELETE FROM long_term_goals
       WHERE id = $1
         AND user_id = $2
       RETURNING id`,
      [goalId, userId],
    );
    return result.rows.length > 0;
  }

  async deleteAllByUserId(tx: Tx, userId: string): Promise<void> {
    await tx.query(`DELETE FROM long_term_goals WHERE user_id = $1`, [userId]);
  }
}
