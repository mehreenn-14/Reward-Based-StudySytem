import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Pool } from 'pg';
import { loadEnvFileIfExists, getAppConfig } from '../shared/config.js';
import { createPool } from './db.js';

const MIGRATION_FILENAME_PATTERN = /^\d{12}_[a-z0-9_]+\.sql$/;

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

export function defaultMigrationsDir(): string {
  return path.resolve(process.cwd(), 'src/data-access/migrations');
}

/**
 * Forward-only SQL migration runner (ADR-006).
 * Reads YYYYMMDDHHmm_name.sql files in lexicographical order and applies any not yet recorded
 * in schema_migrations. Already-applied migrations are never re-run or modified.
 */
export async function runMigrations(
  pool: Pool,
  migrationsDir: string = defaultMigrationsDir(),
): Promise<MigrationResult> {
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    const entries = await fs.readdir(migrationsDir);
    const sqlFiles = entries
      .filter((name) => name.endsWith('.sql'))
      .sort((a, b) => a.localeCompare(b));

    for (const filename of sqlFiles) {
      if (!MIGRATION_FILENAME_PATTERN.test(filename)) {
        throw new Error(
          `Invalid migration filename "${filename}". Expected format YYYYMMDDHHmm_name.sql`,
        );
      }
    }

    const appliedRows = await client.query<{ filename: string }>(
      'SELECT filename FROM schema_migrations',
    );
    const appliedSet = new Set(appliedRows.rows.map((r) => r.filename));

    const applied: string[] = [];
    const skipped: string[] = [];

    for (const filename of sqlFiles) {
      if (appliedSet.has(filename)) {
        skipped.push(filename);
        continue;
      }

      const sql = await fs.readFile(path.join(migrationsDir, filename), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [filename]);
        await client.query('COMMIT');
        applied.push(filename);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }

    return { applied, skipped };
  } finally {
    client.release();
  }
}

async function main(): Promise<void> {
  loadEnvFileIfExists();
  const config = getAppConfig();
  const pool = createPool(config.databaseUrl);
  try {
    const result = await runMigrations(pool);
    console.log(
      `Migrations complete: ${result.applied.length} applied, ${result.skipped.length} skipped.`,
    );
    for (const name of result.applied) {
      console.log(`  applied: ${name}`);
    }
  } finally {
    await pool.end();
  }
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectExecution) {
  main().catch((err: unknown) => {
    console.error('Migration failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
