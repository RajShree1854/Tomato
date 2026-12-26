import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { EvalService } from './eval.service.js';

const evalActorsBodySchema = z.object({
  riders: z.number().int().min(0).max(500),
  restaurants: z.number().int().min(0).max(500),
  customers: z.number().int().min(0).max(1000),
  near: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(20).default(2),
});

const evalActorsResponseSchema = z.object({
  riders: z.array(
    z.object({
      id: z.uuid(),
      token: z.string(),
      capacity: z.number().int(),
    }),
  ),
  restaurants: z.array(
    z.object({
      id: z.uuid(),
      token: z.string(),
    }),
  ),
  customers: z.array(
    z.object({
      id: z.uuid(),
      token: z.string(),
    }),
  ),
});

export interface EvalRoutesDeps {
  evalService: EvalService;
}

export async function evalRoutes(app: FastifyInstance, deps: EvalRoutesDeps): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.post(
    '/api/eval/actors',
    {
      schema: {
        tags: ['eval'],
        body: evalActorsBodySchema,
        response: {
          200: evalActorsResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const result = await deps.evalService.createActors(request.body);
      return reply.status(200).send(result);
    },
  );
}
