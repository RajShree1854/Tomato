import pg from 'pg';
import type { Pool, PoolClient } from 'pg';
import type { AppConfig } from './config.js';
import { withTimeout } from './timeout.js';

const { Pool: PgPool } = pg;

export function createPool(
  config: AppConfig,
  onError: (error: Error) => void,
  applicationName = 'tomato-live-api',
): Pool {
  const pool = new PgPool({
    connectionString: config.DATABASE_URL,
    max: config.DB_POOL_MAX,
    connectionTimeoutMillis: config.DB_CONNECT_TIMEOUT_MS,
    idleTimeoutMillis: config.DB_IDLE_TIMEOUT_MS,
    statement_timeout: config.DB_STATEMENT_TIMEOUT_MS,
    application_name: applicationName,
  });
  pool.on('error', onError);
  return pool;
}

export async function withTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      client.release(true);
      throw error;
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function pingDatabase(pool: Pool, timeoutMs: number): Promise<void> {
  await withTimeout(pool.query('SELECT 1'), timeoutMs, 'postgres ping');
}

export async function closePool(pool: Pool): Promise<void> {
  await pool.end();
}

export function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === '23505'
  );
}

export type DbClient = PoolClient;
