import type { Pool, QueryResult, QueryResultRow } from 'pg';
import type { Tx } from '../shared/types.js';

export interface WallNoteRecord {
  id: string;
  userId: string;
  text: string;
  createdAt: Date;
  updatedAt: Date;
}

interface RawWallNoteRow {
  id: string;
  user_id: string;
  text: string;
  created_at: Date;
  updated_at: Date;
}

interface Queryable {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<R>>;
}

function mapRow(row: RawWallNoteRow): WallNoteRecord {
  return {
    id: row.id,
    userId: row.user_id,
    text: row.text,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const SELECT_COLUMNS = `
  id,
  user_id,
  text,
  created_at,
  updated_at
`;

export class WallNoteRepository {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async lockActiveUser(tx: Tx, userId: string): Promise<boolean> {
    const result = await tx.query<{ id: string }>(
      `SELECT id
       FROM user_profiles
       WHERE id = $1
         AND deleted_at IS NULL
       FOR SHARE`,
      [userId],
    );
    return result.rows.length > 0;
  }

  async lockNotesForUser(tx: Tx, userId: string): Promise<void> {
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [userId]);
  }

  async countByUserId(tx: Tx, userId: string): Promise<number> {
    const result = await tx.query<{ count: string }>(
      `SELECT count(*)::text AS count
       FROM wall_notes
       WHERE user_id = $1`,
      [userId],
    );
    return Number(result.rows[0]?.count ?? 0);
  }

  async create(tx: Tx, userId: string, text: string): Promise<WallNoteRecord> {
    const result = await tx.query<RawWallNoteRow>(
      `INSERT INTO wall_notes (user_id, text)
       VALUES ($1, $2)
       RETURNING ${SELECT_COLUMNS}`,
      [userId, text],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error('Failed to create wall note');
    }
    return mapRow(row);
  }

  async findAllByUserId(
    userId: string,
    queryable: Queryable = this.pool,
  ): Promise<WallNoteRecord[]> {
    const result = await queryable.query<RawWallNoteRow>(
      `SELECT ${SELECT_COLUMNS}
       FROM wall_notes
       WHERE user_id = $1
       ORDER BY created_at DESC, id DESC`,
      [userId],
    );
    return result.rows.map(mapRow);
  }

  async update(
    tx: Tx,
    noteId: string,
    userId: string,
    text: string,
    updatedAt: Date,
  ): Promise<WallNoteRecord | null> {
    const result = await tx.query<RawWallNoteRow>(
      `UPDATE wall_notes
       SET text = $1,
           updated_at = $2
       WHERE id = $3
         AND user_id = $4
       RETURNING ${SELECT_COLUMNS}`,
      [text, updatedAt, noteId, userId],
    );
    const row = result.rows[0];
    return row ? mapRow(row) : null;
  }

  async delete(tx: Tx, noteId: string, userId: string): Promise<boolean> {
    const result = await tx.query<{ id: string }>(
      `DELETE FROM wall_notes
       WHERE id = $1
         AND user_id = $2
       RETURNING id`,
      [noteId, userId],
    );
    return result.rows.length > 0;
  }

  async deleteAllForUser(tx: Tx, userId: string): Promise<void> {
    await tx.query('DELETE FROM wall_notes WHERE user_id = $1', [userId]);
  }
}
