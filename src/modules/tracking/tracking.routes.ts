import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { AuthGuards } from '../../shared/auth.js';
import { AppError } from '../../shared/errors.js';
import type { OrdersRepository } from '../orders/orders.repository.js';
import type { LocationStore } from '../riders/locationStore.js';
import type { EtaService } from './eta.service.js';
import type { TrackingHub, TrackingMessage } from './tracking.hub.js';

const paramsSchema = z.object({
  id: z.uuid(),
});

const HEARTBEAT_INTERVAL_MS = 15_000;

function formatSse(event: string, data: Record<string, unknown>): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export interface TrackingRoutesDeps {
  authGuards: AuthGuards;
  ordersRepo: OrdersRepository;
  locationStore: LocationStore;
  etaService: EtaService;
  trackingHub: TrackingHub;
  corsOrigins: readonly string[];
}

export async function trackingRoutes(app: FastifyInstance, deps: TrackingRoutesDeps): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const allowedOrigins = new Set(deps.corsOrigins);

  typed.get(
    '/api/orders/:id/track',
    {
      preHandler: [
        deps.authGuards.authenticateStream,
        deps.authGuards.requireRoles('customer', 'admin'),
      ],
      schema: {
        tags: ['tracking'],
        security: [{ bearerAuth: [] }],
        params: paramsSchema,
      },
    },
    async (request, reply) => {
      const orderId = request.params.id;
      const actor = request.auth!;

      const buffer: TrackingMessage[] = [];
      let buffering = true;

      const writeEvent = (message: TrackingMessage): void => {
        if (reply.raw.writableEnded || reply.raw.destroyed) {
          return;
        }
        reply.raw.write(formatSse(message.event, message.data));
      };

      const unsubscribe = await deps.trackingHub.subscribe(orderId, (message) => {
        if (buffering) {
          buffer.push(message);
          return;
        }
        writeEvent(message);
      });

      let cleaned = false;
      let heartbeat: NodeJS.Timeout | undefined;
      const cleanup = async (): Promise<void> => {
        if (cleaned) {
          return;
        }
        cleaned = true;
        if (heartbeat) {
          clearInterval(heartbeat);
        }
        await unsubscribe();
      };

      let order;
      let riderPosition;
      let etaSeconds;
      try {
        order = await deps.ordersRepo.getWithRestaurant(orderId);
        if (!order) {
          await cleanup();
          throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
        }
        if (actor.role === 'customer' && order.customer_id !== actor.sub) {
          await cleanup();
          throw new AppError(403, 'FORBIDDEN', 'You cannot track another customer order');
        }

        const acceptedAt = await deps.ordersRepo.getAcceptedAt(orderId);
        riderPosition = order.rider_id
          ? await deps.locationStore.getPosition(order.rider_id)
          : null;
        etaSeconds = await deps.etaService.estimate({
          id: order.id,
          status: order.status,
          riderId: order.rider_id,
          restaurant: { lat: order.restaurant_lat, lng: order.restaurant_lng },
          drop: { lat: order.drop_lat, lng: order.drop_lng },
          acceptedAt,
        });
      } catch (error) {
        await cleanup();
        throw error;
      }

      const originHeader = request.headers.origin;
      const headers: Record<string, string> = {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      };
      if (typeof originHeader === 'string' && (allowedOrigins.has('*') || allowedOrigins.has(originHeader))) {
        headers['Access-Control-Allow-Origin'] = originHeader;
        headers['Vary'] = 'Origin';
      }

      reply.hijack();
      reply.raw.writeHead(200, headers);
      reply.raw.flushHeaders();

      request.raw.once('close', () => {
        void cleanup();
      });
      request.raw.once('aborted', () => {
        void cleanup();
      });

      writeEvent({
        event: 'snapshot',
        data: {
          order_id: order.id,
          status: order.status,
          payment_status: order.payment_status,
          rider_id: order.rider_id,
          rider_location: riderPosition
            ? {
                lat: riderPosition.lat,
                lng: riderPosition.lng,
                at: new Date(riderPosition.atMs).toISOString(),
              }
            : null,
          eta_seconds: etaSeconds,
        },
      });

      buffering = false;
      for (const message of buffer) {
        writeEvent(message);
      }
      buffer.length = 0;

      heartbeat = setInterval(() => {
        writeEvent({ event: 'heartbeat', data: {} });
      }, HEARTBEAT_INTERVAL_MS);
      heartbeat.unref?.();
    },
  );
}
