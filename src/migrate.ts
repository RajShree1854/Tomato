import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './shared/config.js';
import { closePool, createPool } from './shared/db.js';
import { runMigrations } from './shared/migrate.js';

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

async function main(): Promise<void> {
  const config = loadConfig();
  const pool = createPool(config, (error) => {
    process.stderr.write(`${JSON.stringify({ level: 'error', msg: error.message })}\n`);
  });

  try {
    const applied = await runMigrations(pool, migrationsDir);
    process.stdout.write(`${JSON.stringify({ level: 'info', msg: 'migrations complete', applied })}\n`);
  } finally {
    await closePool(pool);
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${JSON.stringify({ level: 'fatal', msg: message })}\n`);
  process.exitCode = 1;
});
