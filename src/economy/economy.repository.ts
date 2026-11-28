import type { Pool, QueryResult, QueryResultRow } from 'pg';
import { DOMAIN_CONFIG } from '../shared/config.js';
import type { Tx } from '../shared/types.js';
import type { WalletBalances } from './economy.interface.js';

interface Queryable {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<R>>;
}

/**
 * Data access for EconomyService (ADR-001, ADR-002, ADR-003).
 * The only SQL in the economy module. It writes only `wallets` and `economy_transactions`.
 * Every function runs on the transaction handle opened by the orchestrating service.
 */

export type LedgerKind =
  | 'AWARD'
  | 'REDEEM'
  | 'ESCROW_HOLD'
  | 'ESCROW_PAYOUT'
  | 'ESCROW_REFUND'
  | 'MONTHLY_RESET';

export interface LockedWallet {
  pointsBalance: number;
  reservedPoints: number;
  coinsBalance: number;
  /** True when last_reset_month is before the month start passed to lockWallet (UTC League Month). */
  isStale: boolean;
}

export interface LedgerRowInput {
  userId: string;
  kind: LedgerKind;
  pointsDelta: number;
  reservedDelta: number;
  coinsDelta: number;
  key: string;
  refType: string | null;
  refId: string | null;
  createdAt: Date;
}

export interface ResetBatchWallet {
  userId: string;
  oldPoints: number;
}

/** Creates the wallet once; a second call for the same user changes nothing. */
export async function insertWallet(tx: Tx, userId: string, monthStart: string): Promise<void> {
  await tx.query(
    `INSERT INTO wallets (user_id, last_reset_month)
     VALUES ($1, $2::date)
     ON CONFLICT (user_id) DO NOTHING`,
    [userId, monthStart],
  );
}

/**
 * Locks the wallet row until the transaction ends and returns its balances.
 * Returns null when the wallet does not exist.
 */
export async function lockWallet(
  tx: Tx,
  userId: string,
  monthStart: string,
): Promise<LockedWallet | null> {
  const { rows } = await tx.query<{
    points_balance: number;
    reserved_points: number;
    coins_balance: number;
    is_stale: boolean;
  }>(
    `SELECT points_balance, reserved_points, coins_balance,
            (last_reset_month < $2::date) AS is_stale
     FROM wallets
     WHERE user_id = $1
     FOR UPDATE`,
    [userId, monthStart],
  );
  const row = rows[0];
  if (!row) {
    return null;
  }
  return {
    pointsBalance: row.points_balance,
    reservedPoints: row.reserved_points,
    coinsBalance: row.coins_balance,
    isStale: row.is_stale,
  };
}

/**
 * Single-wallet form of the monthly reset (ADR-003). The caller holds the wallet lock and has
 * checked that the wallet is stale and holds no staked Points. Records the old balance as a
 * negative ledger delta and never touches coins_balance.
 */
export async function resetWalletPoints(
  tx: Tx,
  userId: string,
  monthStart: string,
  oldPoints: number,
  createdAt: Date,
): Promise<void> {
  await tx.query(
    `INSERT INTO economy_transactions (user_id, kind, points_delta, award_key, created_at)
     VALUES ($1, 'MONTHLY_RESET', $2, $3, $4)`,
    [userId, oldPoints === 0 ? 0 : -oldPoints, `reset:${userId}:${monthStart}`, createdAt],
  );
  await tx.query(
    `UPDATE wallets
     SET points_balance = 0, last_reset_month = $2::date
     WHERE user_id = $1`,
    [userId, monthStart],
  );
}

/**
 * Resets one locked batch and writes its ledger rows atomically (ADR-003).
 * SKIP LOCKED allows another reset caller to make progress without waiting.
 */
export async function resetDueBatch(
  tx: Tx,
  monthStart: string,
  batchSize: number,
  createdAt: Date,
): Promise<ResetBatchWallet[]> {
  const { rows } = await tx.query<{
    user_id: string;
    old_points: number;
  }>(
    `WITH due AS (
       SELECT user_id, points_balance AS old_points
       FROM wallets
       WHERE last_reset_month < $1::date AND reserved_points = 0
       ORDER BY user_id
       LIMIT $2
       FOR UPDATE SKIP LOCKED
     ),
     updated AS (
       UPDATE wallets w
       SET points_balance = 0, last_reset_month = $1::date
       FROM due
       WHERE w.user_id = due.user_id
       RETURNING w.user_id, due.old_points
     ),
     inserted AS (
       INSERT INTO economy_transactions (user_id, kind, points_delta, award_key, created_at)
       SELECT user_id, 'MONTHLY_RESET', -old_points,
              'reset:' || user_id || ':' || $1::text, $3
       FROM updated
       RETURNING user_id
     )
     SELECT updated.user_id, updated.old_points
     FROM updated
     JOIN inserted USING (user_id)`,
    [monthStart, batchSize, createdAt],
  );
  return rows.map((row) => ({ userId: row.user_id, oldPoints: row.old_points }));
}

/** Returns stale wallets that are still skipped because they hold reserved Points. */
export async function selectSkippedResetWalletIds(
  queryable: Queryable,
  monthStart: string,
): Promise<string[]> {
  const { rows } = await queryable.query<{ user_id: string }>(
    `SELECT user_id
     FROM wallets
     WHERE last_reset_month < $1::date AND reserved_points > 0
     ORDER BY user_id`,
    [monthStart],
  );
  return rows.map((row) => row.user_id);
}

/** True when a ledger row with this award_key (award, purchase or reset key) already exists. */
export async function ledgerKeyExists(tx: Tx, key: string): Promise<boolean> {
  const { rows } = await tx.query(
    `SELECT 1 FROM economy_transactions WHERE award_key = $1`,
    [key],
  );
  return rows.length > 0;
}

/**
 * Inserts one ledger row keyed by award_key. Returns false when the key already exists,
 * in which case nothing was inserted (ADR-002: ON CONFLICT (award_key) DO NOTHING).
 */
export async function insertLedgerRow(tx: Tx, row: LedgerRowInput): Promise<boolean> {
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO economy_transactions
       (user_id, kind, points_delta, reserved_delta, coins_delta, award_key, ref_type, ref_id, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (award_key) DO NOTHING
     RETURNING id`,
    [
      row.userId,
      row.kind,
      row.pointsDelta,
      row.reservedDelta,
      row.coinsDelta,
      row.key,
      row.refType,
      row.refId,
      row.createdAt,
    ],
  );
  return rows.length > 0;
}

/** Adds Points and Coins to the wallet. Only called after a ledger row was inserted. */
export async function creditWallet(
  tx: Tx,
  userId: string,
  points: number,
  coins: number,
): Promise<void> {
  await tx.query(
    `UPDATE wallets
     SET points_balance = points_balance + $2,
         coins_balance  = coins_balance  + $3
     WHERE user_id = $1`,
    [userId, points, coins],
  );
}

/** Conditional Coin deduction (ADR-002 ASR 3). Returns false when the balance is too low. */
export async function debitCoins(tx: Tx, userId: string, coins: number): Promise<boolean> {
  const { rows } = await tx.query(
    `UPDATE wallets
     SET coins_balance = coins_balance - $2
     WHERE user_id = $1 AND coins_balance >= $2
     RETURNING user_id`,
    [userId, coins],
  );
  return rows.length > 0;
}

/**
 * Adjusts points_balance and reserved_points atomically under an existing wallet lock (ADR-002).
 * Never touches coins_balance.
 */
export async function adjustWalletPointsAndReserved(
  tx: Tx,
  userId: string,
  pointsDelta: number,
  reservedDelta: number,
): Promise<void> {
  await tx.query(
    `UPDATE wallets
     SET points_balance  = points_balance  + $2,
         reserved_points = reserved_points + $3
     WHERE user_id = $1`,
    [userId, pointsDelta, reservedDelta],
  );
}

/**
 * Inserts one escrow ledger row (ESCROW_HOLD, ESCROW_PAYOUT, or ESCROW_REFUND) with NULL award_key (ADR-002).
 */
export async function insertEscrowLedgerRow(
  tx: Tx,
  row: {
    userId: string;
    kind: 'ESCROW_HOLD' | 'ESCROW_PAYOUT' | 'ESCROW_REFUND';
    pointsDelta: number;
    reservedDelta: number;
    refType: string;
    refId: string;
    createdAt: Date;
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO economy_transactions
       (user_id, kind, points_delta, reserved_delta, coins_delta, ref_type, ref_id, created_at)
     VALUES ($1, $2, $3, $4, 0, $5, $6, $7)`,
    [
      row.userId,
      row.kind,
      row.pointsDelta,
      row.reservedDelta,
      row.refType,
      row.refId,
      row.createdAt,
    ],
  );
}

/**
 * Sums AWARD points_delta for a Student in [from, to) (inclusive of from, exclusive of to) (BR-011, ADR-002).
 * Excludes ESCROW_HOLD, ESCROW_PAYOUT, ESCROW_REFUND, REDEEM, and MONTHLY_RESET rows.
 */
export async function sumEarnedAwardPoints(
  tx: Tx,
  userId: string,
  from: Date,
  to: Date,
): Promise<number> {
  const { rows } = await tx.query<{ total: number }>(
    `SELECT COALESCE(SUM(points_delta), 0)::int AS total
     FROM economy_transactions
     WHERE user_id = $1
       AND kind = 'AWARD'
       AND created_at >= $2
       AND created_at < $3`,
    [userId, from, to],
  );
  return rows[0]?.total ?? 0;
}

/** Read-only lookup of a Student's wallet balances. Returns null when no wallet exists. */
export async function selectWalletBalances(
  queryable: Queryable,
  userId: string,
): Promise<WalletBalances | null> {
  const { rows } = await queryable.query<{
    points_balance: number;
    reserved_points: number;
    total_points: number;
    coins_balance: number;
  }>(
    `SELECT points_balance, reserved_points, total_points, coins_balance
     FROM wallets
     WHERE user_id = $1`,
    [userId],
  );
  const row = rows[0];
  if (!row) {
    return null;
  }
  return {
    points: row.points_balance,
    stakedPoints: row.reserved_points,
    totalPoints: row.total_points,
    coins: row.coins_balance,
  };
}

/**
 * Internal row returned by the leaderboard query.
 * userId is kept server-side only; it is stripped by the service layer before returning to callers.
 */
export interface LeaderboardQueryRow {
  userId: string;
  rank: number;
  displayName: string;
  totalPoints: number;
  isTopRow: boolean;
}

/**
 * ADR-004 read-only exception: joins wallets with user_profiles for display_name.
 * Ranks all eligible Students first (RANK() over all Students at READ COMMITTED),
 * then returns the configured top rows plus connected viewers' own rows.
 * Excluded: Students with deleted_at set or display_name IS NULL.
 * Tie groups crossing the row limit are cut by lower(display_name), then user_id.
 * Uses Pool (not Tx) — this query runs outside any transaction.
 */
export async function queryLeaderboard(
  pool: Pool,
  connectedUserIds: string[],
): Promise<LeaderboardQueryRow[]> {
  const { rows } = await pool.query<{
    user_id: string;
    rank: string;
    display_name: string;
    total_points: number;
    is_top_row: boolean;
  }>(
    `WITH ranked AS (
       SELECT w.user_id,
              p.display_name,
              w.total_points,
              RANK() OVER (ORDER BY w.total_points DESC) AS rank,
              ROW_NUMBER() OVER (
                ORDER BY w.total_points DESC, lower(p.display_name), w.user_id
              ) AS leaderboard_position
       FROM wallets w
       JOIN user_profiles p ON p.id = w.user_id
       WHERE p.deleted_at IS NULL
         AND p.display_name IS NOT NULL
     )
     SELECT user_id, rank, display_name, total_points,
            (leaderboard_position <= $2) AS is_top_row
     FROM ranked
     WHERE leaderboard_position <= $2
        OR user_id = ANY($1::uuid[])
     ORDER BY leaderboard_position`,
    [connectedUserIds, DOMAIN_CONFIG.LEADERBOARD_TOP_ROWS],
  );
  return rows.map((r) => ({
    userId: r.user_id,
    rank: Number(r.rank),
    displayName: r.display_name,
    totalPoints: r.total_points,
    isTopRow: r.is_top_row,
  }));
}
