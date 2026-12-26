import { Redis } from 'ioredis';
import type { AppConfig } from './config.js';
import { withTimeout } from './timeout.js';

export function createRedis(config: AppConfig, onError: (error: Error) => void): Redis {
  const client = new Redis(config.REDIS_URL, {
    connectTimeout: config.REDIS_CONNECT_TIMEOUT_MS,
    commandTimeout: config.REDIS_COMMAND_TIMEOUT_MS,
    maxRetriesPerRequest: 3,
    enableReadyCheck: true,
    lazyConnect: false,
    retryStrategy: (times: number) => Math.min(times * 100, 2000),
  });
  client.on('error', onError);
  return client;
}

export function createBlockingRedis(config: AppConfig, onError: (error: Error) => void): Redis {
  const client = new Redis(config.REDIS_URL, {
    connectTimeout: config.REDIS_CONNECT_TIMEOUT_MS,
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
    lazyConnect: false,
    retryStrategy: (times: number) => Math.min(times * 100, 2000),
  });
  client.on('error', onError);
  return client;
}

export async function pingRedis(client: Redis, timeoutMs: number): Promise<void> {
  const reply = await withTimeout(client.ping(), timeoutMs, 'redis ping');
  if (reply !== 'PONG') {
    throw new Error(`Unexpected redis ping response: ${reply}`);
  }
}

export async function closeRedis(client: Redis): Promise<void> {
  try {
    await withTimeout(client.quit(), 3000, 'redis quit');
  } catch {
    client.disconnect();
  }
}
