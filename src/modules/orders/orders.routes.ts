import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { AuthGuards } from '../../shared/auth.js';
import { AppError } from '../../shared/errors.js';
import { createRateLimitHook, type RateLimiter } from '../../shared/rateLimit.js';
import type { OrdersService } from './orders.service.js';

const pointSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

const itemSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  qty: z.number().int().min(1).max(100).optional(),
  price: z.number().int().min(0).max(1_000_000).optional(),
});

const createOrderBodySchema = z
  .object({
    restaurant_id: z.uuid().optional(),
    restaurantId: z.uuid().optional(),
    items: z.array(itemSchema).max(50).optional(),
    drop: pointSchema.optional(),
  })
  .superRefine((data, ctx) => {
    if (!data.restaurant_id && !data.restaurantId) {
      ctx.addIssue({
        code: 'custom',
        path: ['restaurant_id'],
        message: 'restaurant_id is required',
      });
    }
    if (data.restaurant_id && data.restaurantId && data.restaurant_id !== data.restaurantId) {
      ctx.addIssue({
        code: 'custom',
        path: ['restaurantId'],
        message: 'restaurant_id and restaurantId must match when both are provided',
      });
    }
  });

const orderParamsSchema = z.object({
  id: z.uuid(),
});

const orderStatusSchema = z.enum([
  'PLACED',
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED',
]);

const transitionBodySchema = z.object({
  status: orderStatusSchema,
  reason: z.string().trim().min(1).max(255).optional(),
});

const orderResponseSchema = z.object({
  id: z.uuid(),
  customer_id: z.uuid(),
  restaurant_id: z.uuid(),
  rider_id: z.uuid().nullable(),
  status: orderStatusSchema,
  payment_status: z.enum(['PENDING', 'PAID', 'REFUND_PENDING']),
  total: z.number().int(),
  items: z.array(
    z.object({
      name: z.string(),
      qty: z.number().int(),
      price: z.number().int(),
    }),
  ),
  drop: pointSchema,
  ready_at: z.string().nullable(),
  created_at: z.string(),
});

export interface OrdersRoutesDeps {
  ordersService: OrdersService;
  authGuards: AuthGuards;
  rateLimiter: RateLimiter;
  ordersRateLimitPerMin: number;
}

export async function ordersRoutes(app: FastifyInstance, deps: OrdersRoutesDeps): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const ordersLimiter = createRateLimitHook(
    deps.rateLimiter,
    'orders',
    deps.ordersRateLimitPerMin,
    60_000,
    (request) => request.auth?.sub ?? request.ip,
  );

  typed.post(
    '/api/orders',
    {
      preHandler: [
        deps.authGuards.authenticate,
        deps.authGuards.requireRoles('customer'),
        ordersLimiter,
      ],
      schema: {
        tags: ['orders'],
        security: [{ bearerAuth: [] }],
        body: createOrderBodySchema,
        response: {
          200: orderResponseSchema,
          201: orderResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const idempotencyKey = request.headers['idempotency-key'];
      if (typeof idempotencyKey !== 'string' || idempotencyKey.trim().length === 0) {
        throw new AppError(400, 'MISSING_IDEMPOTENCY_KEY', 'Idempotency-Key header is required');
      }
      const restaurantId = request.body.restaurant_id ?? request.body.restaurantId!;
      const result = await deps.ordersService.create(request.auth!.sub, {
        restaurantId,
        items: request.body.items,
        drop: request.body.drop,
        idempotencyKey,
      });
      return reply.status(result.created ? 201 : 200).send(result.order);
    },
  );

  typed.get(
    '/api/orders/:id',
    {
      preHandler: [deps.authGuards.authenticate],
      schema: {
        tags: ['orders'],
        security: [{ bearerAuth: [] }],
        params: orderParamsSchema,
        response: {
          200: orderResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const order = await deps.ordersService.get(request.params.id, request.auth!);
      return reply.status(200).send(order);
    },
  );

  typed.post(
    '/api/orders/:id/status',
    {
      preHandler: [deps.authGuards.authenticate],
      schema: {
        tags: ['orders'],
        security: [{ bearerAuth: [] }],
        params: orderParamsSchema,
        body: transitionBodySchema,
        response: {
          200: orderResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const order = await deps.ordersService.transition(
        request.params.id,
        request.auth!,
        request.body.status,
        request.body.reason,
      );
      return reply.status(200).send(order);
    },
  );
}
