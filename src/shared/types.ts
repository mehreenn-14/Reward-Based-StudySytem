import type { QueryResult, QueryResultRow } from 'pg';

export type AfterCommitCallback = () => void | Promise<void>;

/**
 * Transaction handle opened by an orchestrating service and passed into callees (ADR-001).
 * Callbacks registered with afterCommit run after COMMIT and are discarded on rollback.
 */
export interface Tx {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<R>>;
  afterCommit(callback: AfterCommitCallback): void;
}

/**
 * Authenticated request context populated by auth middleware (ADR-001).
 * Controllers pass userId, userTimezone, and userEmail into service methods as explicit parameters.
 */
export interface RequestContext {
  userId: string;
  userTimezone: string;
  userEmail: string | null;
  profileComplete: boolean;
}
