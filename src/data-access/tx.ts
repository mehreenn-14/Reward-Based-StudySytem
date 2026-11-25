import type { Pool, QueryResult, QueryResultRow } from 'pg';
import type { AfterCommitCallback, Tx } from '../shared/types.js';

export interface TransactionManager {
  run<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
}

/**
 * Runs a unit of work inside a PostgreSQL transaction (ADR-001).
 * Callbacks registered via tx.afterCommit run strictly after COMMIT and after the
 * database connection has been released. Any error rolls back and discards all callbacks.
 */
export async function withTransaction<T>(
  pool: Pool,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  const callbacks: AfterCommitCallback[] = [];
  let settled = false;

  const tx: Tx = {
    query<R extends QueryResultRow = QueryResultRow>(
      text: string,
      values?: readonly unknown[],
    ): Promise<QueryResult<R>> {
      return client.query<R>(text, values ? [...values] : undefined);
    },
    afterCommit(callback: AfterCommitCallback): void {
      if (settled) {
        throw new Error('Cannot register afterCommit callback after transaction has settled');
      }
      callbacks.push(callback);
    },
  };

  let result: T;
  let committed = false;

  try {
    await client.query('BEGIN');
    result = await fn(tx);
    await client.query('COMMIT');
    committed = true;
    settled = true;
  } catch (err) {
    settled = true;
    callbacks.length = 0;
    try {
      await client.query('ROLLBACK');
    } catch {
      // Preserve the original failure that triggered rollback.
    }
    throw err;
  } finally {
    client.release();
  }

  if (committed) {
    for (const callback of callbacks) {
      await callback();
    }
  }

  return result;
}

export function createTransactionManager(pool: Pool): TransactionManager {
  return {
    run<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
      return withTransaction(pool, fn);
    },
  };
}
