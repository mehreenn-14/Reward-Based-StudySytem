import { Pool } from 'pg';

export function createPool(connectionString: string | undefined): Pool {
  if (!connectionString || connectionString.trim() === '') {
    throw new Error('Database connection string is not configured');
  }
  return new Pool({ connectionString });
}

export async function checkDatabaseHealth(pool: Pool): Promise<boolean> {
  try {
    await pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}
