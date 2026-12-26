import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { AuthGuards } from '../../shared/auth.js';
import { createRateLimitHook, type RateLimiter } from '../../shared/rateLimit.js';
import type { SupportService } from './support.service.js';

const askBodySchema = z.object({
  question: z.string().trim().min(1).max(500),
  order_id: z.uuid().optional(),
});

const askResponseSchema = z.object({
  answer: z.string(),
  order_id: z.uuid(),
  status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  eta_seconds: z.number().int().min(0),
  delay: z.object({
    reason: z.enum([
      'RIDER_OFFLINE',
      'PAYMENT_PENDING',
      'RESTAURANT_NOT_ACCEPTED',
      'SLOW_PREPARATION',
      'NO_RIDER_AVAILABLE',
      'OFFERS_UNANSWERED',
      'SLOW_PICKUP',
      'SLOW_DELIVERY',
      'ON_TIME',
    ]),
    detail: z.string(),
  }),
  source: z.enum(['llm', 'rules']),
});

export interface SupportRoutesDeps {
  supportService: SupportService;
  authGuards: AuthGuards;
  rateLimiter: RateLimiter;
  supportRateLimitPerMin: number;
}

export async function supportRoutes(app: FastifyInstance, deps: SupportRoutesDeps): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const supportLimiter = createRateLimitHook(
    deps.rateLimiter,
    'support',
    deps.supportRateLimitPerMin,
    60_000,
    (request) => request.auth?.sub ?? request.ip,
  );

  typed.post(
    '/api/support/ask',
    {
      preHandler: [
        deps.authGuards.authenticate,
        deps.authGuards.requireRoles('customer'),
        supportLimiter,
      ],
      schema: {
        tags: ['support'],
        security: [{ bearerAuth: [] }],
        body: askBodySchema,
        response: {
          200: askResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const result = await deps.supportService.ask(request.auth!.sub, {
        question: request.body.question,
        orderId: request.body.order_id,
      });
      return reply.status(200).send(result);
    },
  );
}
