import type { Pool, QueryResult, QueryResultRow } from 'pg';
import type { Tx } from '../shared/types.js';
import type { TaskPriority } from './task.status.js';

export interface TaskRecord {
  id: string;
  userId: string;
  title: string;
  priority: TaskPriority;
  targetDate: string;
  isCompleted: boolean;
  createdAt: Date;
}

interface RawTaskRow {
  id: string;
  user_id: string;
  title: string;
  priority: TaskPriority;
  target_date: string;
  is_completed: boolean;
  created_at: Date;
}

interface Queryable {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<R>>;
}

function mapRow(row: RawTaskRow): TaskRecord {
  return {
    id: row.id,
    userId: row.user_id,
    title: row.title,
    priority: row.priority,
    targetDate: row.target_date,
    isCompleted: row.is_completed,
    createdAt: row.created_at,
  };
}

// Select DATE via to_char so pg never shifts calendar dates into host local time.
const SELECT_COLUMNS = `
  id,
  user_id,
  title,
  priority,
  to_char(target_date, 'YYYY-MM-DD') AS target_date,
  is_completed,
  created_at
`;

export interface InsertTaskParams {
  userId: string;
  title: string;
  priority: TaskPriority;
  targetDate: string;
}

/**
 * Data Access Layer for TaskService (owns tasks exclusively; ADR-001).
 */
export class TaskRepository {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async create(tx: Tx, params: InsertTaskParams): Promise<TaskRecord> {
    const result = await tx.query<RawTaskRow>(
      `INSERT INTO tasks (user_id, title, priority, target_date)
       VALUES ($1, $2, $3, $4::date)
       RETURNING ${SELECT_COLUMNS}`,
      [params.userId, params.title, params.priority, params.targetDate],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error('Failed to create task');
    }
    return mapRow(row);
  }

  async findAllByUserId(
    userId: string,
    queryable: Queryable = this.pool,
  ): Promise<TaskRecord[]> {
    const result = await queryable.query<RawTaskRow>(
      `SELECT ${SELECT_COLUMNS}
       FROM tasks
       WHERE user_id = $1
       ORDER BY target_date DESC, created_at DESC, id DESC`,
      [userId],
    );
    return result.rows.map(mapRow);
  }

  async findByIdForUserForUpdate(
    tx: Tx,
    taskId: string,
    userId: string,
  ): Promise<TaskRecord | null> {
    const result = await tx.query<RawTaskRow>(
      `SELECT ${SELECT_COLUMNS}
       FROM tasks
       WHERE id = $1
         AND user_id = $2
       FOR UPDATE`,
      [taskId, userId],
    );
    const row = result.rows[0];
    return row ? mapRow(row) : null;
  }

  async updatePriority(
    tx: Tx,
    taskId: string,
    userId: string,
    priority: TaskPriority,
  ): Promise<TaskRecord | null> {
    const result = await tx.query<RawTaskRow>(
      `UPDATE tasks
       SET priority = $1
       WHERE id = $2
         AND user_id = $3
         AND is_completed = false
       RETURNING ${SELECT_COLUMNS}`,
      [priority, taskId, userId],
    );
    const row = result.rows[0];
    return row ? mapRow(row) : null;
  }

  async updateTargetDate(
    tx: Tx,
    taskId: string,
    userId: string,
    targetDate: string,
  ): Promise<TaskRecord | null> {
    const result = await tx.query<RawTaskRow>(
      `UPDATE tasks
       SET target_date = $1::date
       WHERE id = $2
         AND user_id = $3
         AND is_completed = false
       RETURNING ${SELECT_COLUMNS}`,
      [targetDate, taskId, userId],
    );
    const row = result.rows[0];
    return row ? mapRow(row) : null;
  }

  async markCompleted(
    tx: Tx,
    taskId: string,
    userId: string,
  ): Promise<TaskRecord | null> {
    const result = await tx.query<RawTaskRow>(
      `UPDATE tasks
       SET is_completed = true
       WHERE id = $1
         AND user_id = $2
         AND is_completed = false
       RETURNING ${SELECT_COLUMNS}`,
      [taskId, userId],
    );
    const row = result.rows[0];
    return row ? mapRow(row) : null;
  }

  async deleteAllByUserId(tx: Tx, userId: string): Promise<void> {
    await tx.query(`DELETE FROM tasks WHERE user_id = $1`, [userId]);
  }
}
