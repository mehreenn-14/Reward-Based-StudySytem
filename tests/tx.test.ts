import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { withTransaction } from '../src/data-access/tx.js';
import {
  cleanTestTables,
  createTestPool,
  ensureTestMigrationsApplied,
} from './setup/test-db.js';

describe('Transaction helper with tx.afterCommit (Key Check 2, ADR-001)', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = createTestPool();
    await ensureTestMigrationsApplied(pool);
  });

  beforeEach(async () => {
    await cleanTestTables(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('runs afterCommit callbacks exactly once in order after COMMIT is visible to other connections', async () => {
    const events: string[] = [];

    const userId = await withTransaction(pool, async (tx) => {
      const { rows } = await tx.query<{ id: string }>(
        `INSERT INTO user_profiles (auth_subject, email) VALUES ('tx-commit-1', 'c@example.com') RETURNING id`,
      );
      const id = rows[0]!.id;

      tx.afterCommit(async () => {
        // Query on a separate connection from the pool: must already see the committed row
        const visible = await pool.query<{ id: string }>(
          `SELECT id FROM user_profiles WHERE id = $1`,
          [id],
        );
        expect(visible.rows).toHaveLength(1);
        events.push('first');
      });

      tx.afterCommit(() => {
        events.push('second');
      });

      // Must NOT have run before commit
      expect(events).toEqual([]);
      return id;
    });

    expect(userId).toBeTruthy();
    expect(events).toEqual(['first', 'second']);
  });

  it('runs zero afterCommit callbacks and discards DB changes when the transaction rolls back', async () => {
    let called = 0;

    await expect(
      withTransaction(pool, async (tx) => {
        await tx.query(
          `INSERT INTO user_profiles (auth_subject, email) VALUES ('tx-rollback-1', 'r@example.com')`,
        );
        tx.afterCommit(() => {
          called += 1;
        });
        throw new Error('forced rollback');
      }),
    ).rejects.toThrow('forced rollback');

    expect(called).toBe(0);

    const rows = await pool.query(
      `SELECT id FROM user_profiles WHERE auth_subject = 'tx-rollback-1'`,
    );
    expect(rows.rows).toHaveLength(0);
  });
});
