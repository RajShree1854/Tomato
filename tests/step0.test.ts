import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/shared/config.js';
import { AppError } from '../src/shared/errors.js';
import { listMigrationFiles } from '../src/shared/migrate.js';
import { withTimeout } from '../src/shared/timeout.js';

const baseEnv: NodeJS.ProcessEnv = {
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  DATABASE_URL: 'postgres://localhost:5432/tomato_live',
  REDIS_URL: 'redis://localhost:6379',
  JWT_SECRET: randomBytes(24).toString('hex'),
  WEBHOOK_SECRET: randomBytes(16).toString('hex'),
};

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

async function createTestApp(
  checkPostgres: () => Promise<void> = async () => undefined,
  checkRedis: () => Promise<void> = async () => undefined,
) {
  return buildApp({
    config: loadConfig(baseEnv),
    checkPostgres,
    checkRedis,
  });
}

describe('step 0 foundation', () => {
  it('validates environment config and rejects invalid URLs', () => {
    const config = loadConfig({
      ...baseEnv,
      CORS_ORIGIN: 'https://a.example, https://b.example',
      PORT: '4000',
    });
    expect(config.PORT).toBe(4000);
    expect(config.CORS_ORIGIN).toEqual(['https://a.example', 'https://b.example']);

    expect(() => loadConfig({ ...baseEnv, DATABASE_URL: 'http://localhost:5432/db' })).toThrow();
    expect(() => loadConfig({ ...baseEnv, REDIS_URL: 'http://localhost:6379' })).toThrow();
    expect(() => loadConfig({ LOG_LEVEL: 'silent' })).toThrow();
  });

  it('returns 200 on /health when postgres and redis are healthy', async () => {
    const app = await createTestApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/health',
        headers: { 'x-request-id': 'req_health_ok' },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        status: 'ok',
        checks: { postgres: 'ok', redis: 'ok' },
      });
    } finally {
      await app.close();
    }
  });

  it('returns 503 on /health when any dependency fails', async () => {
    const app = await createTestApp(
      async () => {
        throw new Error('pg down');
      },
      async () => undefined,
    );
    try {
      const response = await app.inject({ method: 'GET', url: '/health' });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({
        status: 'degraded',
        checks: { postgres: 'error', redis: 'ok' },
      });
    } finally {
      await app.close();
    }
  });

  it('serves OpenAPI docs at /docs and /docs/json', async () => {
    const app = await createTestApp();
    try {
      const uiResponse = await app.inject({ method: 'GET', url: '/docs/' });
      expect(uiResponse.statusCode).toBe(200);

      const specResponse = await app.inject({ method: 'GET', url: '/docs/json' });
      expect(specResponse.statusCode).toBe(200);
      const spec = specResponse.json<{ openapi: string; paths: Record<string, unknown> }>();
      expect(spec.openapi).toBe('3.1.0');
      expect(spec.paths['/health']).toBeDefined();
    } finally {
      await app.close();
    }
  });

  it('formats 404, 400 validation, AppError, and 500 errors consistently', async () => {
    const app = await createTestApp();
    app.post(
      '/test-validate',
      { schema: { body: z.object({ count: z.number().int().positive() }) } },
      async () => ({ ok: true }),
    );
    app.get('/test-app-error', async () => {
      throw new AppError(409, 'ILLEGAL_TRANSITION', 'Cannot move DELIVERED to READY');
    });
    app.get('/test-crash', async () => {
      throw new Error('secret database password leaked');
    });

    try {
      const missing = await app.inject({
        method: 'GET',
        url: '/missing',
        headers: { 'x-request-id': 'req_404' },
      });
      expect(missing.statusCode).toBe(404);
      expect(missing.json()).toEqual({
        error: {
          code: 'NOT_FOUND',
          message: 'Route GET /missing not found',
          request_id: 'req_404',
        },
      });

      const invalid = await app.inject({
        method: 'POST',
        url: '/test-validate',
        headers: { 'x-request-id': 'req_400' },
        payload: { count: -1 },
      });
      expect(invalid.statusCode).toBe(400);
      expect(invalid.json()).toMatchObject({
        error: {
          code: 'VALIDATION_ERROR',
          request_id: 'req_400',
        },
      });

      const appErr = await app.inject({
        method: 'GET',
        url: '/test-app-error',
        headers: { 'x-request-id': 'req_409' },
      });
      expect(appErr.statusCode).toBe(409);
      expect(appErr.json()).toEqual({
        error: {
          code: 'ILLEGAL_TRANSITION',
          message: 'Cannot move DELIVERED to READY',
          request_id: 'req_409',
        },
      });

      const crash = await app.inject({
        method: 'GET',
        url: '/test-crash',
        headers: { 'x-request-id': 'req_500' },
      });
      expect(crash.statusCode).toBe(500);
      expect(crash.json()).toEqual({
        error: {
          code: 'INTERNAL_ERROR',
          message: 'Internal server error',
          request_id: 'req_500',
        },
      });
    } finally {
      await app.close();
    }
  });

  it('discovers migration files in deterministic order and enforces timeout', async () => {
    const files = await listMigrationFiles(migrationsDir);
    expect(files).toEqual(['001_init.sql']);

    await expect(
      withTimeout(new Promise<void>(() => undefined), 20, 'hanging op'),
    ).rejects.toThrow('hanging op timed out after 20ms');
  });
});
