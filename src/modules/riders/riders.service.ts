import { computeBestRoute, type ActiveStopTask, type PlannedStop, type Point, type TravelConfig } from '../../shared/geo.js';
import type { OrdersRepository } from '../orders/orders.repository.js';
import type { EtaService } from '../tracking/eta.service.js';
import type { TrackingPublisher } from '../tracking/tracking.hub.js';
import type { LocationStore, OrderTrackingMeta } from './locationStore.js';

export interface RiderRouteResult {
  rider_id: string;
  stops: PlannedStop[];
  total_eta_seconds: number;
}

export class RidersService {
  constructor(
    private readonly locationStore: LocationStore,
    private readonly ordersRepo: OrdersRepository,
    private readonly etaService: EtaService,
    private readonly trackingPublisher: TrackingPublisher,
    private readonly travelConfig: TravelConfig,
  ) {}

  private async resolveOrderMeta(orderId: string): Promise<OrderTrackingMeta | null> {
    const cached = await this.locationStore.getOrderMeta(orderId);
    if (cached) {
      return cached;
    }
    const order = await this.ordersRepo.getWithRestaurant(orderId);
    if (!order || order.status === 'DELIVERED' || order.status === 'CANCELLED') {
      return null;
    }
    const acceptedAt = await this.ordersRepo.getAcceptedAt(order.id);
    const meta: OrderTrackingMeta = {
      orderId: order.id,
      status: order.status,
      restaurantLat: order.restaurant_lat,
      restaurantLng: order.restaurant_lng,
      dropLat: order.drop_lat,
      dropLng: order.drop_lng,
      acceptedAtMs: acceptedAt ? acceptedAt.getTime() : null,
    };
    await this.locationStore.setOrderMeta(meta).catch(() => undefined);
    return meta;
  }

  async recordPing(riderId: string, point: Point, at: Date = new Date()): Promise<void> {
    const orderIds = await this.locationStore.ping(riderId, point, at);
    if (orderIds.length === 0) {
      return;
    }

    const metas: OrderTrackingMeta[] = [];
    for (const orderId of orderIds) {
      const meta = await this.resolveOrderMeta(orderId);
      if (meta) {
        metas.push(meta);
      } else {
        await this.locationStore.removeOrder(riderId, orderId).catch(() => undefined);
      }
    }

    if (metas.length === 0) {
      return;
    }

    const batchedEtas = new Map<string, number>();
    if (metas.length > 1) {
      const tasks: ActiveStopTask[] = metas.map((meta) => ({
        orderId: meta.orderId,
        pickedUp: meta.status === 'PICKED_UP',
        restaurant: { lat: meta.restaurantLat, lng: meta.restaurantLng },
        drop: { lat: meta.dropLat, lng: meta.dropLng },
      }));
      const route = computeBestRoute(point, tasks, this.travelConfig);
      for (const stop of route.stops) {
        if (stop.type === 'drop') {
          batchedEtas.set(stop.order_id, stop.eta_seconds);
        }
      }
    }

    const nowMs = at.getTime();
    await Promise.allSettled(
      metas.map(async (meta) => {
        const etaSeconds =
          batchedEtas.get(meta.orderId) ??
          this.etaService.estimateFromRiderPoint(
            meta.status,
            point,
            { lat: meta.restaurantLat, lng: meta.restaurantLng },
            { lat: meta.dropLat, lng: meta.dropLng },
            meta.acceptedAtMs,
            nowMs,
          );
        await this.trackingPublisher.publish(meta.orderId, {
          event: 'rider_location',
          data: {
            order_id: meta.orderId,
            lat: point.lat,
            lng: point.lng,
            eta_seconds: etaSeconds,
            at: at.toISOString(),
          },
        });
        await this.trackingPublisher.publish(meta.orderId, {
          event: 'eta',
          data: {
            order_id: meta.orderId,
            eta_seconds: etaSeconds,
          },
        });
      }),
    );
  }

  async getRoute(riderId: string): Promise<RiderRouteResult> {
    const orders = await this.ordersRepo.getActiveOrdersForRider(riderId);
    if (orders.length === 0) {
      return { rider_id: riderId, stops: [], total_eta_seconds: 0 };
    }

    const pos = await this.locationStore.getPosition(riderId);
    const start: Point = pos
      ? { lat: pos.lat, lng: pos.lng }
      : { lat: orders[0]!.restaurant_lat, lng: orders[0]!.restaurant_lng };

    const tasks: ActiveStopTask[] = orders.map((order) => ({
      orderId: order.id,
      pickedUp: order.status === 'PICKED_UP',
      restaurant: { lat: order.restaurant_lat, lng: order.restaurant_lng },
      drop: { lat: order.drop_lat, lng: order.drop_lng },
    }));

    const route = computeBestRoute(start, tasks, this.travelConfig);
    return {
      rider_id: riderId,
      stops: route.stops,
      total_eta_seconds: route.totalSeconds,
    };
  }
}
