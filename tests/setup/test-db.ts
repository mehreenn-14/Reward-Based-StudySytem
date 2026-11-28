import type { Pool } from 'pg';
import { createPool } from '../../src/data-access/db.js';
import { runMigrations } from '../../src/data-access/migrate.js';
import { loadEnvFileIfExists } from '../../src/shared/config.js';

function parseDbTarget(connectionString: string): { host: string; port: string; dbName: string } {
  let parsed: URL;
  try {
    parsed = new URL(connectionString);
  } catch {
    throw new Error('TEST_DATABASE_URL is not a valid PostgreSQL connection URL');
  }

  const dbName = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
  return {
    host: parsed.hostname.toLowerCase(),
    port: parsed.port || '5432',
    dbName,
  };
}

/**
 * Safety guard: refuses to run tests or destructive resets unless TEST_DATABASE_URL is set,
 * points to a database whose name ends with `_test`, and differs from DATABASE_URL.
 * Never includes connection strings in error messages.
 */
export function assertSafeTestDatabaseUrl(
  testDatabaseUrl: string | undefined,
  appDatabaseUrl: string | undefined,
): string {
  if (!testDatabaseUrl || testDatabaseUrl.trim() === '') {
    throw new Error(
      'TEST_DATABASE_URL is not set. Configure TEST_DATABASE_URL in .env pointing to a *_test database.',
    );
  }

  const trimmedTest = testDatabaseUrl.trim();
  const trimmedApp = appDatabaseUrl?.trim();

  if (trimmedApp && trimmedTest === trimmedApp) {
    throw new Error('Refusing to run tests: TEST_DATABASE_URL must not equal DATABASE_URL.');
  }

  const testTarget = parseDbTarget(trimmedTest);
  if (!testTarget.dbName.endsWith('_test')) {
    throw new Error(
      `Refusing to run tests: test database name "${testTarget.dbName}" must end with "_test".`,
    );
  }

  if (trimmedApp) {
    try {
      const appTarget = parseDbTarget(trimmedApp);
      if (
        appTarget.host === testTarget.host &&
        appTarget.port === testTarget.port &&
        appTarget.dbName === testTarget.dbName
      ) {
        throw new Error(
          'Refusing to run tests: TEST_DATABASE_URL targets the same database as DATABASE_URL.',
        );
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Refusing to run tests')) {
        throw err;
      }
      // If DATABASE_URL is malformed, only TEST_DATABASE_URL validation applies.
    }
  }

  return trimmedTest;
}

export function createTestPool(): Pool {
  loadEnvFileIfExists();
  const safeUrl = assertSafeTestDatabaseUrl(
    process.env.TEST_DATABASE_URL,
    process.env.DATABASE_URL,
  );
  return createPool(safeUrl);
}

/**
 * Empties the public schema of the test database after re-verifying current_database() ends with _test.
 */
export async function resetTestSchema(pool: Pool): Promise<void> {
  const { rows } = await pool.query<{ db: string }>('SELECT current_database() AS db');
  const dbName = rows[0]?.db ?? '';
  if (!dbName.endsWith('_test')) {
    throw new Error(
      `Refusing to reset schema: connected database "${dbName}" does not end with "_test".`,
    );
  }
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
}

export async function ensureTestMigrationsApplied(pool: Pool): Promise<void> {
  await runMigrations(pool);
}

export async function cleanTestTables(pool: Pool): Promise<void> {
  await pool.query(
    'TRUNCATE TABLE system_alerts, scheduled_reminders, reminder_schedules, study_payments, study_segments, study_sessions, long_term_goals, rewards, tasks, economy_transactions, wallets, user_profiles RESTART IDENTITY CASCADE;',
  );
}
