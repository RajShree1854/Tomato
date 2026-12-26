import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { userRoleSchema } from '../../shared/auth.js';
import { createRateLimitHook, type RateLimiter } from '../../shared/rateLimit.js';
import type { AuthService } from './auth.service.js';

const registerBodySchema = z.object({
  email: z.email().max(255),
  password: z.string().min(8).max(128),
  role: z.enum(['customer', 'restaurant', 'rider']),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
});

const loginBodySchema = z.object({
  email: z.email().max(255),
  password: z.string().min(1).max(128),
});

const authResponseSchema = z.object({
  user: z.object({
    id: z.uuid(),
    role: userRoleSchema,
    email: z.email(),
  }),
  token: z.string(),
});

export interface AuthRoutesDeps {
  authService: AuthService;
  rateLimiter: RateLimiter;
  loginRateLimitPerMin: number;
}

export async function authRoutes(app: FastifyInstance, deps: AuthRoutesDeps): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const loginLimiter = createRateLimitHook(
    deps.rateLimiter,
    'login',
    deps.loginRateLimitPerMin,
    60_000,
    (request) => request.ip,
  );

  typed.post(
    '/api/auth/register',
    {
      schema: {
        tags: ['auth'],
        body: registerBodySchema,
        response: {
          201: authResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const result = await deps.authService.register(request.body);
      return reply.status(201).send(result);
    },
  );

  typed.post(
    '/api/auth/login',
    {
      preHandler: [loginLimiter],
      schema: {
        tags: ['auth'],
        body: loginBodySchema,
        response: {
          200: authResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const result = await deps.authService.login(request.body);
      return reply.status(200).send(result);
    },
  );
}
