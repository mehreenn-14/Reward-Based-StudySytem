import type { Pool, QueryResult, QueryResultRow } from 'pg';
import type { Tx } from '../shared/types.js';

export interface RewardRecord {
  id: string;
  userId: string;
  title: string;
  cost: number;
  createdAt: Date;
}

interface RawRewardRow {
  id: string;
  user_id: string;
  title: string;
  cost: number;
  created_at: Date;
}

interface Queryable {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<R>>;
}

function mapRow(row: RawRewardRow): RewardRecord {
  return {
    id: row.id,
    userId: row.user_id,
    title: row.title,
    cost: row.cost,
    createdAt: row.created_at,
  };
}

const SELECT_COLUMNS = `
  id,
  user_id,
  title,
  cost,
  created_at
`;

export interface InsertRewardParams {
  userId: string;
  title: string;
  cost: number;
}

export interface UpdateRewardParams {
  title: string;
  cost: number;
}

/**
 * Data Access Layer for RewardService (owns rewards exclusively; ADR-001).
 */
export class RewardRepository {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async create(tx: Tx, params: InsertRewardParams): Promise<RewardRecord> {
    const result = await tx.query<RawRewardRow>(
      `INSERT INTO rewards (user_id, title, cost)
       VALUES ($1, $2, $3)
       RETURNING ${SELECT_COLUMNS}`,
      [params.userId, params.title, params.cost],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error('Failed to create reward');
    }
    return mapRow(row);
  }

  async findAllByUserId(
    userId: string,
    queryable: Queryable = this.pool,
  ): Promise<RewardRecord[]> {
    const result = await queryable.query<RawRewardRow>(
      `SELECT ${SELECT_COLUMNS}
       FROM rewards
       WHERE user_id = $1
       ORDER BY created_at DESC, id DESC`,
      [userId],
    );
    return result.rows.map(mapRow);
  }

  async findByIdForUser(
    tx: Tx,
    rewardId: string,
    userId: string,
  ): Promise<RewardRecord | null> {
    const result = await tx.query<RawRewardRow>(
      `SELECT ${SELECT_COLUMNS}
       FROM rewards
       WHERE id = $1
         AND user_id = $2`,
      [rewardId, userId],
    );
    const row = result.rows[0];
    return row ? mapRow(row) : null;
  }

  async findByIdForUserForUpdate(
    tx: Tx,
    rewardId: string,
    userId: string,
  ): Promise<RewardRecord | null> {
    const result = await tx.query<RawRewardRow>(
      `SELECT ${SELECT_COLUMNS}
       FROM rewards
       WHERE id = $1
         AND user_id = $2
       FOR UPDATE`,
      [rewardId, userId],
    );
    const row = result.rows[0];
    return row ? mapRow(row) : null;
  }

  async update(
    tx: Tx,
    rewardId: string,
    userId: string,
    params: UpdateRewardParams,
  ): Promise<RewardRecord | null> {
    const result = await tx.query<RawRewardRow>(
      `UPDATE rewards
       SET title = $1,
           cost = $2
       WHERE id = $3
         AND user_id = $4
       RETURNING ${SELECT_COLUMNS}`,
      [params.title, params.cost, rewardId, userId],
    );
    const row = result.rows[0];
    return row ? mapRow(row) : null;
  }

  async delete(tx: Tx, rewardId: string, userId: string): Promise<boolean> {
    const result = await tx.query<{ id: string }>(
      `DELETE FROM rewards
       WHERE id = $1
         AND user_id = $2
       RETURNING id`,
      [rewardId, userId],
    );
    return result.rows.length > 0;
  }

  async deleteAllByUserId(tx: Tx, userId: string): Promise<void> {
    await tx.query(`DELETE FROM rewards WHERE user_id = $1`, [userId]);
  }
}
