import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import type { AuthContext } from '../../shared/auth.js';
import { withTransaction } from '../../shared/db.js';
import { AppError } from '../../shared/errors.js';
import type { Point } from '../../shared/geo.js';
import type { DispatchQueue } from '../../shared/queue.js';
import type { LocationStore } from '../riders/locationStore.js';
import type { EtaService } from '../tracking/eta.service.js';
import type { TrackingPublisher } from '../tracking/tracking.hub.js';
import type {
  OrderItem,
  OrderRecord,
  OrderWithRestaurant,
  OrdersRepository,
} from './orders.repository.js';
import {
  actorMatchesOrder,
  findTransitionRule,
  type OrderStatus,
  type PaymentStatus,
} from './stateMachine.js';

export interface CreateOrderInput {
  restaurantId: string;
  items?: ReadonlyArray<{ name?: string | undefined; qty?: number | undefined; price?: number | undefined }> | undefined;
  drop?: Point | undefined;
  idempotencyKey: string;
}

export interface OrderResponse {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total: number;
  items: OrderItem[];
  drop: Point;
  ready_at: string | null;
  created_at: string;
}

export interface CreateOrderResult {
  order: OrderResponse;
  created: boolean;
}

function normalizeItems(
  rawItems: CreateOrderInput['items'],
): { items: OrderItem[]; total: number } {
  if (!rawItems || rawItems.length === 0) {
    return { items: [], total: 100 };
  }
  const items: OrderItem[] = [];
  let total = 0;
  for (const item of rawItems) {
    const name = item.name?.trim() || 'Item';
    const qty = item.qty ?? 1;
    const price = item.price ?? 100;
    items.push({ name, qty, price });
    total += qty * price;
  }
  return { items, total };
}

function hashOrderRequest(restaurantId: string, items: OrderItem[], drop: Point): string {
  const canonical = JSON.stringify({
    restaurant_id: restaurantId,
    items,
    drop: { lat: drop.lat, lng: drop.lng },
  });
  return createHash('sha256').update(canonical).digest('hex');
}

function toOrderResponse(row: OrderRecord): OrderResponse {
  return {
    id: row.id,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    rider_id: row.rider_id,
    status: row.status,
    payment_status: row.payment_status,
    total: row.total,
    items: row.items,
    drop: { lat: row.drop_lat, lng: row.drop_lng },
    ready_at: row.ready_at ? row.ready_at.toISOString() : null,
    created_at: row.created_at.toISOString(),
  };
}

export class OrdersService {
  constructor(
    private readonly pool: Pool,
    private readonly ordersRepo: OrdersRepository,
    private readonly dispatchQueue: DispatchQueue,
    private readonly locationStore: LocationStore,
    private readonly etaService: EtaService,
    private readonly trackingPublisher: TrackingPublisher,
  ) {}

  async create(customerId: string, input: CreateOrderInput): Promise<CreateOrderResult> {
    const idempotencyKey = input.idempotencyKey.trim();
    if (idempotencyKey.length === 0 || idempotencyKey.length > 128) {
      throw new AppError(400, 'MISSING_IDEMPOTENCY_KEY', 'Idempotency-Key header is required');
    }

    const actorsResult = await this.pool.query<{
      id: string;
      role: string;
      lat: number | null;
      lng: number | null;
    }>(
      `SELECT id, role, lat, lng FROM users WHERE id = ANY($1::uuid[])`,
      [[customerId, input.restaurantId]],
    );

    const customer = actorsResult.rows.find((row) => row.id === customerId);
    const restaurant = actorsResult.rows.find((row) => row.id === input.restaurantId);
    if (!restaurant || restaurant.role !== 'restaurant' || restaurant.lat === null || restaurant.lng === null) {
      throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found');
    }

    const dropLat = input.drop?.lat ?? customer?.lat;
    const dropLng = input.drop?.lng ?? customer?.lng;
    if (dropLat === undefined || dropLat === null || dropLng === undefined || dropLng === null) {
      throw new AppError(400, 'DROP_REQUIRED', 'Drop coordinates are required');
    }

    const drop: Point = { lat: dropLat, lng: dropLng };
    const { items, total } = normalizeItems(input.items);
    const requestHash = hashOrderRequest(input.restaurantId, items, drop);

    const result = await withTransaction(this.pool, async (client) => {
      const inserted = await client.query<OrderRecord>(
        `INSERT INTO orders (
           customer_id, restaurant_id, total, items,
           drop_lat, drop_lng, idempotency_key, request_hash
         )
         VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8)
         ON CONFLICT (customer_id, idempotency_key) DO NOTHING
         RETURNING id, customer_id, restaurant_id, rider_id, status, payment_status,
                   total, items, drop_lat, drop_lng, idempotency_key, request_hash,
                   ready_at, created_at`,
        [
          customerId,
          input.restaurantId,
          total,
          JSON.stringify(items),
          drop.lat,
          drop.lng,
          idempotencyKey,
          requestHash,
        ],
      );

      if (inserted.rows[0]) {
        const order = inserted.rows[0];
        await this.ordersRepo.recordEvent(client, order.id, 'ORDER_CREATED', customerId, {
          status: order.status,
          total: order.total,
        });
        return { order, created: true };
      }

      const existingResult = await client.query<OrderRecord>(
        `SELECT id, customer_id, restaurant_id, rider_id, status, payment_status,
                total, items, drop_lat, drop_lng, idempotency_key, request_hash,
                ready_at, created_at
         FROM orders
         WHERE customer_id = $1 AND idempotency_key = $2`,
        [customerId, idempotencyKey],
      );
      const existing = existingResult.rows[0];
      if (!existing) {
        throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'Order creation conflict, retry');
      }
      if (existing.request_hash !== requestHash) {
        throw new AppError(
          422,
          'IDEMPOTENCY_KEY_REUSED',
          'Idempotency-Key was already used with a different request payload',
        );
      }
      return { order: existing, created: false };
    });

    if (result.created) {
      await this.locationStore
        .setOrderMeta({
          orderId: result.order.id,
          status: result.order.status,
          restaurantLat: restaurant.lat,
          restaurantLng: restaurant.lng,
          dropLat: drop.lat,
          dropLng: drop.lng,
          acceptedAtMs: null,
        })
        .catch(() => undefined);
    }

    return {
      order: toOrderResponse(result.order),
      created: result.created,
    };
  }

  async get(orderId: string, actor: AuthContext): Promise<OrderResponse> {
    const order = await this.ordersRepo.getById(orderId);
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }

    const canView =
      actor.role === 'admin' ||
      (actor.role === 'customer' && actor.sub === order.customer_id) ||
      (actor.role === 'restaurant' && actor.sub === order.restaurant_id) ||
      (actor.role === 'rider' && actor.sub === order.rider_id);

    if (!canView) {
      throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
    }

    return toOrderResponse(order);
  }

  async transition(
    orderId: string,
    actor: AuthContext,
    nextStatus: OrderStatus,
    reason?: string,
  ): Promise<OrderResponse> {
    const outcome = await withTransaction(this.pool, async (client) => {
      const orderResult = await client.query<OrderWithRestaurant>(
        `SELECT o.id, o.customer_id, o.restaurant_id, o.rider_id, o.status, o.payment_status,
                o.total, o.items, o.drop_lat, o.drop_lng, o.idempotency_key, o.request_hash,
                o.ready_at, o.created_at,
                u.lat AS restaurant_lat, u.lng AS restaurant_lng
         FROM orders o
         JOIN users u ON u.id = o.restaurant_id
         WHERE o.id = $1
         FOR UPDATE OF o`,
        [orderId],
      );

      const order = orderResult.rows[0];
      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
      }

      const rule = findTransitionRule(order.status, nextStatus);
      if (!rule) {
        throw new AppError(
          409,
          'ILLEGAL_TRANSITION',
          `Cannot move ${order.status} to ${nextStatus}`,
        );
      }

      if (
        !actorMatchesOrder(rule.allowedActors, actor.sub, actor.role, {
          customerId: order.customer_id,
          restaurantId: order.restaurant_id,
          riderId: order.rider_id,
        })
      ) {
        if (rule.requiresAssignedRider && order.rider_id === null && actor.role === 'rider') {
          throw new AppError(409, 'ILLEGAL_TRANSITION', 'Order has no assigned rider');
        }
        throw new AppError(403, 'FORBIDDEN', 'Actor cannot perform this status transition');
      }

      if (rule.requiresPaid && order.payment_status !== 'PAID') {
        throw new AppError(409, 'ILLEGAL_TRANSITION', 'Order must be paid before accepting');
      }

      if (rule.requiresAssignedRider && order.rider_id === null) {
        throw new AppError(409, 'ILLEGAL_TRANSITION', 'Order has no assigned rider');
      }

      let freedRiderId: string | null = null;
      let shouldDispatchWaiting = false;
      let pickupEtaSeconds: number | null = null;

      if (nextStatus === 'CANCELLED' && order.status === 'READY') {
        const liveOfferLookup = await client.query<{
          id: string;
          rider_id: string;
          status: 'PENDING' | 'ACCEPTED';
        }>(
          `SELECT id, rider_id, status
           FROM offers
           WHERE order_id = $1 AND status IN ('PENDING', 'ACCEPTED')`,
          [orderId],
        );
        const liveOffer = liveOfferLookup.rows[0];
        const riderToLock = liveOffer?.rider_id ?? order.rider_id;
        if (riderToLock) {
          await client.query(`SELECT 1 FROM riders WHERE user_id = $1 FOR UPDATE`, [riderToLock]);
        }
        if (liveOffer) {
          const lockedOfferResult = await client.query<{
            id: string;
            rider_id: string;
            status: 'PENDING' | 'ACCEPTED';
          }>(
            `SELECT id, rider_id, status FROM offers WHERE id = $1 FOR UPDATE`,
            [liveOffer.id],
          );
          const lockedOffer = lockedOfferResult.rows[0];
          if (lockedOffer?.status === 'PENDING') {
            const released = await client.query(
              `UPDATE offers SET status = 'REVOKED' WHERE id = $1 AND status = 'PENDING'`,
              [lockedOffer.id],
            );
            if (released.rowCount === 1) {
              await client.query(
                `UPDATE riders SET reserved_count = reserved_count - 1
                 WHERE user_id = $1 AND reserved_count > 0`,
                [lockedOffer.rider_id],
              );
              await this.ordersRepo.recordEvent(client, orderId, 'OFFER_REVOKED', actor.sub, {
                offer_id: lockedOffer.id,
                rider_id: lockedOffer.rider_id,
                reason: reason ?? 'ORDER_CANCELLED',
              });
              shouldDispatchWaiting = true;
            }
          } else if (lockedOffer?.status === 'ACCEPTED') {
            const revoked = await client.query(
              `UPDATE offers SET status = 'REVOKED' WHERE id = $1 AND status = 'ACCEPTED'`,
              [lockedOffer.id],
            );
            if (revoked.rowCount === 1) {
              await client.query(
                `UPDATE riders SET active_count = active_count - 1
                 WHERE user_id = $1 AND active_count > 0`,
                [lockedOffer.rider_id],
              );
              await this.ordersRepo.recordEvent(client, orderId, 'ASSIGNMENT_REVOKED', actor.sub, {
                offer_id: lockedOffer.id,
                rider_id: lockedOffer.rider_id,
                reason: reason ?? 'ORDER_CANCELLED',
              });
              freedRiderId = lockedOffer.rider_id;
              shouldDispatchWaiting = true;
            }
          }
        }
      }

      if (nextStatus === 'DELIVERED' && order.rider_id) {
        await client.query(`SELECT 1 FROM riders WHERE user_id = $1 FOR UPDATE`, [order.rider_id]);
        const freed = await client.query(
          `UPDATE riders SET active_count = active_count - 1
           WHERE user_id = $1 AND active_count > 0`,
          [order.rider_id],
        );
        if (freed.rowCount !== 1) {
          throw new AppError(409, 'ILLEGAL_TRANSITION', 'Rider active count invariant conflict');
        }
        freedRiderId = order.rider_id;
        shouldDispatchWaiting = true;
      }

      if (nextStatus === 'PICKED_UP') {
        pickupEtaSeconds = await this.etaService.estimate({
          id: order.id,
          status: 'PICKED_UP',
          riderId: order.rider_id,
          restaurant: { lat: order.restaurant_lat, lng: order.restaurant_lng },
          drop: { lat: order.drop_lat, lng: order.drop_lng },
          acceptedAt: null,
        });
      }

      const nextPaymentStatus =
        nextStatus === 'CANCELLED' && order.payment_status === 'PAID'
          ? 'REFUND_PENDING'
          : order.payment_status;
      const clearRider = nextStatus === 'CANCELLED';

      const updatedResult = await client.query<OrderRecord>(
        `UPDATE orders
         SET status = $1::text,
             payment_status = $2::text,
             ready_at = CASE WHEN $1::text = 'READY' THEN now() ELSE ready_at END,
             rider_id = CASE WHEN $3::boolean THEN NULL ELSE rider_id END
         WHERE id = $4 AND status = $5::text
         RETURNING id, customer_id, restaurant_id, rider_id, status, payment_status,
                   total, items, drop_lat, drop_lng, idempotency_key, request_hash,
                   ready_at, created_at`,
        [nextStatus, nextPaymentStatus, clearRider, orderId, order.status],
      );

      const updated = updatedResult.rows[0];
      if (!updated) {
        throw new AppError(409, 'ILLEGAL_TRANSITION', 'Order status changed concurrently');
      }

      const eventData: Record<string, unknown> = {
        from: order.status,
        to: nextStatus,
      };
      if (reason !== undefined) {
        eventData['reason'] = reason;
      }
      if (pickupEtaSeconds !== null) {
        eventData['eta_seconds'] = pickupEtaSeconds;
      }
      if (nextPaymentStatus !== order.payment_status) {
        eventData['payment_status'] = nextPaymentStatus;
      }

      await this.ordersRepo.recordEvent(client, orderId, 'STATUS_CHANGED', actor.sub, eventData);

      return {
        updated,
        restaurantLat: order.restaurant_lat,
        restaurantLng: order.restaurant_lng,
        freedRiderId,
        shouldDispatchWaiting,
        pickupEtaSeconds,
      };
    });

    const { updated, freedRiderId, shouldDispatchWaiting, pickupEtaSeconds } = outcome;

    if (freedRiderId) {
      await this.locationStore.removeOrder(freedRiderId, updated.id).catch(() => undefined);
    }

    if (updated.status === 'DELIVERED' || updated.status === 'CANCELLED') {
      await this.locationStore.deleteOrderMeta(updated.id).catch(() => undefined);
    } else {
      const existingMeta = await this.locationStore.getOrderMeta(updated.id).catch(() => null);
      const acceptedAtMs =
        updated.status === 'ACCEPTED'
          ? Date.now()
          : (existingMeta?.acceptedAtMs ?? null);
      await this.locationStore
        .setOrderMeta({
          orderId: updated.id,
          status: updated.status,
          restaurantLat: outcome.restaurantLat,
          restaurantLng: outcome.restaurantLng,
          dropLat: updated.drop_lat,
          dropLng: updated.drop_lng,
          acceptedAtMs,
        })
        .catch(() => undefined);
    }

    if (updated.status === 'READY') {
      await this.dispatchQueue.enqueueDispatchOrder(updated.id);
    }
    if (shouldDispatchWaiting) {
      await this.dispatchQueue.enqueueDispatchWaiting();
    }

    const etaSeconds =
      pickupEtaSeconds ??
      (await this.etaService.estimate({
        id: updated.id,
        status: updated.status,
        riderId: updated.rider_id,
        restaurant: { lat: outcome.restaurantLat, lng: outcome.restaurantLng },
        drop: { lat: updated.drop_lat, lng: updated.drop_lng },
        acceptedAt: updated.status === 'ACCEPTED' ? new Date() : null,
      }));

    await this.trackingPublisher
      .publish(updated.id, {
        event: 'status',
        data: {
          order_id: updated.id,
          status: updated.status,
          payment_status: updated.payment_status,
          rider_id: updated.rider_id,
          eta_seconds: etaSeconds,
        },
      })
      .catch(() => undefined);

    return toOrderResponse(updated);
  }
}
