import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Pool, PoolClient } from 'pg';

const MIGRATION_LOCK_KEY = '7382910456123456';

export async function listMigrationFiles(migrationsDir: string): Promise<string[]> {
  const entries = await readdir(migrationsDir, { withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  if (files.length === 0) {
    throw new Error(`No SQL migration files found in ${migrationsDir}`);
  }

  return files;
}

async function applyMigration(client: PoolClient, version: string, sql: string): Promise<void> {
  await client.query('BEGIN');
  try {
    await client.query(sql);
    await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [version]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

export async function runMigrations(pool: Pool, migrationsDir: string): Promise<string[]> {
  const resolvedDir = resolve(migrationsDir);
  const files = await listMigrationFiles(resolvedDir);
  const client = await pool.connect();
  const applied: string[] = [];
  let lockHeld = false;
  let destroyClient = false;

  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    lockHeld = true;

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    const existing = await client.query<{ version: string }>(
      'SELECT version FROM schema_migrations',
    );
    const appliedSet = new Set(existing.rows.map((row) => row.version));

    for (const file of files) {
      if (appliedSet.has(file)) {
        continue;
      }
      const sql = await readFile(join(resolvedDir, file), 'utf8');
      await applyMigration(client, file, sql);
      applied.push(file);
    }

    return applied;
  } catch (error) {
    destroyClient = true;
    throw error;
  } finally {
    if (lockHeld) {
      try {
        await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
      } catch {
        destroyClient = true;
      }
    }
    client.release(destroyClient);
  }
}
