import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Redis } from 'ioredis';
import { AppError } from './errors.js';

const RATE_LIMIT_LUA = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local pttl = redis.call('PTTL', KEYS[1])
if pttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  pttl = tonumber(ARGV[1])
end
return { current, pttl }
`;

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

export interface RateLimiter {
  check(key: string, limit: number, windowMs: number): Promise<RateLimitResult>;
}

export class RedisRateLimiter implements RateLimiter {
  constructor(private readonly redis: Redis) {}

  async check(key: string, limit: number, windowMs: number): Promise<RateLimitResult> {
    const raw = (await this.redis.eval(RATE_LIMIT_LUA, 1, `rl:${key}`, String(windowMs))) as [
      number | string,
      number | string,
    ];
    const count = Number(raw[0]);
    const pttl = Math.max(0, Number(raw[1]));
    return {
      allowed: count <= limit,
      remaining: Math.max(0, limit - count),
      retryAfterSeconds: Math.max(1, Math.ceil(pttl / 1000)),
    };
  }
}

export function createRateLimitHook(
  limiter: RateLimiter,
  scope: string,
  limit: number,
  windowMs: number,
  keyFn: (request: FastifyRequest) => string,
) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const identifier = keyFn(request);
    let result: RateLimitResult;
    try {
      result = await limiter.check(`${scope}:${identifier}`, limit, windowMs);
    } catch (error) {
      request.log.warn({ err: error, scope }, 'Rate limiter unavailable, allowing request');
      return;
    }

    reply.header('X-RateLimit-Limit', String(limit));
    reply.header('X-RateLimit-Remaining', String(result.remaining));
    if (!result.allowed) {
      reply.header('Retry-After', String(result.retryAfterSeconds));
      throw new AppError(429, 'RATE_LIMITED', 'Rate limit exceeded');
    }
  };
}
