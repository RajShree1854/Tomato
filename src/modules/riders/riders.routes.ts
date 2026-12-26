import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { AuthGuards } from '../../shared/auth.js';
import { createRateLimitHook, type RateLimiter } from '../../shared/rateLimit.js';
import type { RidersService } from './riders.service.js';

const riderParamsSchema = z.object({
  id: z.uuid(),
});

const locationBodySchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

const routeResponseSchema = z.object({
  rider_id: z.uuid(),
  stops: z.array(
    z.object({
      order_id: z.uuid(),
      type: z.enum(['pickup', 'drop']),
      lat: z.number(),
      lng: z.number(),
      eta_seconds: z.number().int().min(0),
    }),
  ),
  total_eta_seconds: z.number().int().min(0),
});

export interface RidersRoutesDeps {
  ridersService: RidersService;
  authGuards: AuthGuards;
  rateLimiter: RateLimiter;
  locationRateLimitPerMin: number;
}

export async function ridersRoutes(app: FastifyInstance, deps: RidersRoutesDeps): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const locationLimiter = createRateLimitHook(
    deps.rateLimiter,
    'location',
    deps.locationRateLimitPerMin,
    60_000,
    (request) => request.auth?.sub ?? request.ip,
  );

  typed.post(
    '/api/riders/:id/location',
    {
      preHandler: [
        deps.authGuards.authenticate,
        deps.authGuards.requireSelfRider,
        locationLimiter,
      ],
      schema: {
        tags: ['riders'],
        security: [{ bearerAuth: [] }],
        params: riderParamsSchema,
        body: locationBodySchema,
      },
    },
    async (request, reply) => {
      await deps.ridersService.recordPing(request.params.id, request.body);
      return reply.status(204).send();
    },
  );

  typed.get(
    '/api/riders/:id/route',
    {
      preHandler: [deps.authGuards.authenticate, deps.authGuards.requireSelfRider],
      schema: {
        tags: ['riders'],
        security: [{ bearerAuth: [] }],
        params: riderParamsSchema,
        response: {
          200: routeResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const route = await deps.ridersService.getRoute(request.params.id);
      return reply.status(200).send(route);
    },
  );
}
