import type { Pool, QueryResult, QueryResultRow } from 'pg';
import type { Tx } from '../shared/types.js';

export interface UserProfileRecord {
  id: string;
  authSubject: string | null;
  email: string | null;
  displayName: string | null;
  userTimezone: string;
  timezoneChangedAt: Date | null;
  deletedAt: Date | null;
}

interface RawUserProfileRow {
  id: string;
  auth_subject: string | null;
  email: string | null;
  display_name: string | null;
  user_timezone: string;
  timezone_changed_at: Date | null;
  deleted_at: Date | null;
}

interface Queryable {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<R>>;
}

function mapRow(row: RawUserProfileRow): UserProfileRecord {
  return {
    id: row.id,
    authSubject: row.auth_subject,
    email: row.email,
    displayName: row.display_name,
    userTimezone: row.user_timezone,
    timezoneChangedAt: row.timezone_changed_at,
    deletedAt: row.deleted_at,
  };
}

const SELECT_COLUMNS = `
  id,
  auth_subject,
  email,
  display_name,
  user_timezone,
  timezone_changed_at,
  deleted_at
`;

/**
 * Data Access Layer for UserService (owns user_profiles exclusively; ADR-001).
 */
export class UserRepository {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async findByAuthSubject(
    authSubject: string,
    queryable: Queryable = this.pool,
  ): Promise<UserProfileRecord | null> {
    const result = await queryable.query<RawUserProfileRow>(
      `SELECT ${SELECT_COLUMNS}
       FROM user_profiles
       WHERE auth_subject = $1`,
      [authSubject],
    );
    const row = result.rows[0];
    return row ? mapRow(row) : null;
  }

  async findById(
    userId: string,
    queryable: Queryable = this.pool,
  ): Promise<UserProfileRecord | null> {
    const result = await queryable.query<RawUserProfileRow>(
      `SELECT ${SELECT_COLUMNS}
       FROM user_profiles
       WHERE id = $1`,
      [userId],
    );
    const row = result.rows[0];
    return row ? mapRow(row) : null;
  }

  async findByIdForUpdate(tx: Tx, userId: string): Promise<UserProfileRecord | null> {
    const result = await tx.query<RawUserProfileRow>(
      `SELECT ${SELECT_COLUMNS}
       FROM user_profiles
       WHERE id = $1
       FOR UPDATE`,
      [userId],
    );
    const row = result.rows[0];
    return row ? mapRow(row) : null;
  }

  async insertIfAbsent(
    tx: Tx,
    authSubject: string,
    email: string,
  ): Promise<UserProfileRecord> {
    await tx.query(
      `INSERT INTO user_profiles (auth_subject, email)
       VALUES ($1, $2)
       ON CONFLICT (auth_subject) DO NOTHING`,
      [authSubject, email],
    );

    const existing = await this.findByAuthSubject(authSubject, tx);
    if (!existing) {
      throw new Error('Failed to load provisioned user profile');
    }
    return existing;
  }

  async completeSetup(
    tx: Tx,
    userId: string,
    displayName: string,
    timezone: string,
  ): Promise<UserProfileRecord | null> {
    const result = await tx.query<RawUserProfileRow>(
      `UPDATE user_profiles
       SET display_name = $1,
           user_timezone = $2
       WHERE id = $3
         AND display_name IS NULL
         AND deleted_at IS NULL
       RETURNING ${SELECT_COLUMNS}`,
      [displayName, timezone, userId],
    );
    const row = result.rows[0];
    return row ? mapRow(row) : null;
  }

  async updateTimezone(
    tx: Tx,
    userId: string,
    timezone: string,
    changedAt: Date,
  ): Promise<UserProfileRecord | null> {
    const result = await tx.query<RawUserProfileRow>(
      `UPDATE user_profiles
       SET user_timezone = $1,
           timezone_changed_at = $2
       WHERE id = $3
         AND deleted_at IS NULL
       RETURNING ${SELECT_COLUMNS}`,
      [timezone, changedAt, userId],
    );
    const row = result.rows[0];
    return row ? mapRow(row) : null;
  }

  /**
   * Anonymises the Student's profile row inside UserService.deleteAccount (AC-024, ADR-005).
   * Clears email, display_name, and auth_subject and sets deleted_at while keeping the row
   * so wallets and economy_transactions remain consistent without personal data.
   */
  async anonymiseProfile(tx: Tx, userId: string, deletedAt: Date): Promise<boolean> {
    const result = await tx.query<{ id: string }>(
      `UPDATE user_profiles
       SET email = NULL,
           display_name = NULL,
           auth_subject = NULL,
           deleted_at = $2
       WHERE id = $1
         AND deleted_at IS NULL
       RETURNING id`,
      [userId, deletedAt],
    );
    return result.rows.length > 0;
  }

  /**
   * Read-only exact case-insensitive lookup of an active Student by display_name (FR-010, S14a).
   * Returns only id and display_name; excludes profiles without display_name or with deleted_at set.
   */
  async findActiveStudentByDisplayName(
    displayName: string,
  ): Promise<{ studentId: string; displayName: string } | null> {
    const result = await this.pool.query<{ id: string; display_name: string }>(
      `SELECT id, display_name
       FROM user_profiles
       WHERE lower(display_name) = lower($1)
         AND display_name IS NOT NULL
         AND deleted_at IS NULL
       LIMIT 1`,
      [displayName],
    );
    const row = result.rows[0];
    return row ? { studentId: row.id, displayName: row.display_name } : null;
  }

  /**
   * Read-only batch lookup of active Students' display names by id (S14a).
   * Deleted or incomplete profiles are omitted.
   */
  async findActiveDisplayNamesByIds(ids: readonly string[]): Promise<Record<string, string>> {
    if (ids.length === 0) {
      return {};
    }
    const result = await this.pool.query<{ id: string; display_name: string }>(
      `SELECT id, display_name
       FROM user_profiles
       WHERE id = ANY($1::uuid[])
         AND display_name IS NOT NULL
         AND deleted_at IS NULL`,
      [ids],
    );
    const names: Record<string, string> = {};
    for (const row of result.rows) {
      names[row.id] = row.display_name;
    }
    return names;
  }
}
