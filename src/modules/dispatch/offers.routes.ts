import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { AuthGuards } from '../../shared/auth.js';
import type { OfferService } from './offers.service.js';

const riderParamsSchema = z.object({
  id: z.uuid(),
});

const offerParamsSchema = z.object({
  id: z.uuid(),
  offerId: z.uuid(),
});

const offersListResponseSchema = z.object({
  offers: z.array(
    z.object({
      offer_id: z.uuid(),
      order_id: z.uuid(),
    }),
  ),
});

const offerActionResponseSchema = z.object({
  offer_id: z.uuid(),
  order_id: z.uuid(),
  status: z.enum(['ACCEPTED', 'DECLINED']),
});

export interface OffersRoutesDeps {
  offerService: OfferService;
  authGuards: AuthGuards;
}

export async function offersRoutes(app: FastifyInstance, deps: OffersRoutesDeps): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    '/api/riders/:id/offers',
    {
      preHandler: [deps.authGuards.authenticate, deps.authGuards.requireSelfRider],
      schema: {
        tags: ['offers'],
        security: [{ bearerAuth: [] }],
        params: riderParamsSchema,
        response: {
          200: offersListResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const offers = await deps.offerService.listPending(request.params.id);
      return reply.status(200).send({ offers });
    },
  );

  typed.post(
    '/api/riders/:id/offers/:offerId/accept',
    {
      preHandler: [deps.authGuards.authenticate, deps.authGuards.requireSelfRider],
      schema: {
        tags: ['offers'],
        security: [{ bearerAuth: [] }],
        params: offerParamsSchema,
        response: {
          200: offerActionResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const result = await deps.offerService.accept(request.params.id, request.params.offerId);
      return reply.status(200).send(result);
    },
  );

  typed.post(
    '/api/riders/:id/offers/:offerId/decline',
    {
      preHandler: [deps.authGuards.authenticate, deps.authGuards.requireSelfRider],
      schema: {
        tags: ['offers'],
        security: [{ bearerAuth: [] }],
        params: offerParamsSchema,
        response: {
          200: offerActionResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const result = await deps.offerService.decline(request.params.id, request.params.offerId);
      return reply.status(200).send(result);
    },
  );
}
