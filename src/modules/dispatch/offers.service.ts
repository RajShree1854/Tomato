import type { Pool } from 'pg';
import { withTransaction } from '../../shared/db.js';
import { AppError } from '../../shared/errors.js';
import type { DispatchQueue } from '../../shared/queue.js';
import type { OrdersRepository } from '../orders/orders.repository.js';
import type { LocationStore } from '../riders/locationStore.js';
import type { EtaService } from '../tracking/eta.service.js';
import type { TrackingPublisher } from '../tracking/tracking.hub.js';
import type { DispatchService } from './dispatch.service.js';

export interface PendingOfferSummary {
  offer_id: string;
  order_id: string;
}

export interface OfferActionResult {
  offer_id: string;
  order_id: string;
  status: 'ACCEPTED' | 'DECLINED';
}

export class OfferService {
  constructor(
    private readonly pool: Pool,
    private readonly ordersRepo: OrdersRepository,
    private readonly dispatchService: DispatchService,
    private readonly dispatchQueue: DispatchQueue,
    private readonly locationStore: LocationStore,
    private readonly etaService: EtaService,
    private readonly trackingPublisher: TrackingPublisher,
  ) {}

  async listPending(riderId: string): Promise<PendingOfferSummary[]> {
    const result = await this.pool.query<PendingOfferSummary>(
      `SELECT id AS offer_id, order_id
       FROM offers
       WHERE rider_id = $1
         AND status = 'PENDING'
         AND expires_at > now()
       ORDER BY expires_at ASC`,
      [riderId],
    );
    return result.rows;
  }

  async accept(riderId: string, offerId: string): Promise<OfferActionResult> {
    const result = await withTransaction(this.pool, async (client) => {
      const lookup = await client.query<{ order_id: string }>(
        `SELECT order_id FROM offers WHERE id = $1 AND rider_id = $2`,
        [offerId, riderId],
      );
      const ref = lookup.rows[0];
      if (!ref) {
        throw new AppError(404, 'OFFER_NOT_FOUND', 'Offer not found');
      }

      const orderResult = await client.query<{
        status: string;
        rider_id: string | null;
        drop_lat: number;
        drop_lng: number;
        restaurant_lat: number;
        restaurant_lng: number;
      }>(
        `SELECT o.status, o.rider_id, o.drop_lat, o.drop_lng,
                u.lat AS restaurant_lat, u.lng AS restaurant_lng
         FROM orders o
         JOIN users u ON u.id = o.restaurant_id
         WHERE o.id = $1
         FOR UPDATE OF o`,
        [ref.order_id],
      );
      const order = orderResult.rows[0];
      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
      }

      await client.query(`SELECT 1 FROM riders WHERE user_id = $1 FOR UPDATE`, [riderId]);

      const offerResult = await client.query<{ status: string }>(
        `SELECT status FROM offers WHERE id = $1 FOR UPDATE`,
        [offerId],
      );
      const offer = offerResult.rows[0];
      if (!offer) {
        throw new AppError(404, 'OFFER_NOT_FOUND', 'Offer not found');
      }

      if (offer.status === 'ACCEPTED' && order.rider_id === riderId) {
        return {
          orderId: ref.order_id,
          alreadyAccepted: true,
          order,
        };
      }

      const updatedOffer = await client.query(
        `UPDATE offers
         SET status = 'ACCEPTED'
         WHERE id = $1 AND status = 'PENDING' AND expires_at > now()`,
        [offerId],
      );
      if (updatedOffer.rowCount !== 1) {
        throw new AppError(409, 'OFFER_UNAVAILABLE', 'Offer expired or no longer pending');
      }

      const updatedOrder = await client.query(
        `UPDATE orders
         SET rider_id = $1
         WHERE id = $2 AND status = 'READY' AND rider_id IS NULL`,
        [riderId, ref.order_id],
      );
      if (updatedOrder.rowCount !== 1) {
        throw new AppError(409, 'OFFER_UNAVAILABLE', 'Order is no longer available for assignment');
      }

      const updatedRider = await client.query(
        `UPDATE riders
         SET reserved_count = reserved_count - 1,
             active_count = active_count + 1
         WHERE user_id = $1 AND reserved_count > 0`,
        [riderId],
      );
      if (updatedRider.rowCount !== 1) {
        throw new AppError(409, 'OFFER_UNAVAILABLE', 'Rider reservation state mismatch');
      }

      await this.ordersRepo.recordEvent(client, ref.order_id, 'OFFER_ACCEPTED', riderId, {
        offer_id: offerId,
        rider_id: riderId,
      });

      return {
        orderId: ref.order_id,
        alreadyAccepted: false,
        order,
      };
    });

    if (!result.alreadyAccepted) {
      await this.locationStore.addOrder(riderId, result.orderId).catch(() => undefined);
      const acceptedAt = await this.ordersRepo.getAcceptedAt(result.orderId);
      const etaSeconds = await this.etaService.estimate({
        id: result.orderId,
        status: 'READY',
        riderId,
        restaurant: {
          lat: result.order.restaurant_lat,
          lng: result.order.restaurant_lng,
        },
        drop: {
          lat: result.order.drop_lat,
          lng: result.order.drop_lng,
        },
        acceptedAt,
      });
      await this.trackingPublisher
        .publish(result.orderId, {
          event: 'status',
          data: {
            order_id: result.orderId,
            status: 'READY',
            rider_id: riderId,
            eta_seconds: etaSeconds,
          },
        })
        .catch(() => undefined);
    }

    return {
      offer_id: offerId,
      order_id: result.orderId,
      status: 'ACCEPTED',
    };
  }

  async decline(riderId: string, offerId: string): Promise<OfferActionResult> {
    const released = await this.dispatchService.releaseOffer(
      offerId,
      'DECLINED',
      riderId,
      riderId,
    );
    if (!released.orderId) {
      throw new AppError(404, 'OFFER_NOT_FOUND', 'Offer not found');
    }
    if (!released.released) {
      throw new AppError(409, 'OFFER_UNAVAILABLE', 'Offer is no longer pending');
    }
    if (released.orderStillWaiting) {
      await this.dispatchQueue.enqueueDispatchOrder(released.orderId);
    }
    return {
      offer_id: offerId,
      order_id: released.orderId,
      status: 'DECLINED',
    };
  }
}
