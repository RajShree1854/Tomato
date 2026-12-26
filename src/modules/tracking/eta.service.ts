import { computeBestRoute, travelSeconds, type ActiveStopTask, type Point, type TravelConfig } from '../../shared/geo.js';
import type { LocationStore } from '../riders/locationStore.js';

export interface EtaOrderInput {
  id: string;
  status: string;
  riderId: string | null;
  restaurant: Point;
  drop: Point;
  acceptedAt: Date | null;
}

export interface EtaConfig extends TravelConfig {
  prepTimeMinutes: number;
  pickupAllowanceSeconds: number;
}

export class EtaService {
  constructor(
    private readonly locationStore: LocationStore,
    private readonly config: EtaConfig,
  ) {}

  private remainingPrepSeconds(acceptedAt: Date | null, nowMs: number): number {
    const fullPrep = Math.round(this.config.prepTimeMinutes * 60);
    if (!acceptedAt) {
      return fullPrep;
    }
    const elapsedSeconds = Math.max(0, Math.round((nowMs - acceptedAt.getTime()) / 1000));
    return Math.max(0, fullPrep - elapsedSeconds);
  }

  async estimate(
    order: EtaOrderInput,
    batchedTasks?: readonly ActiveStopTask[],
    now: Date = new Date(),
  ): Promise<number> {
    if (order.status === 'DELIVERED' || order.status === 'CANCELLED') {
      return 0;
    }

    const restaurantToDrop = travelSeconds(order.restaurant, order.drop, this.config);

    if (order.status === 'PLACED') {
      return (
        Math.round(this.config.prepTimeMinutes * 60) +
        this.config.pickupAllowanceSeconds +
        restaurantToDrop
      );
    }

    if (order.status === 'ACCEPTED') {
      return (
        this.remainingPrepSeconds(order.acceptedAt, now.getTime()) +
        this.config.pickupAllowanceSeconds +
        restaurantToDrop
      );
    }

    if (order.status === 'READY' && !order.riderId) {
      return this.config.pickupAllowanceSeconds + restaurantToDrop;
    }

    const riderPos = order.riderId ? await this.locationStore.getPosition(order.riderId) : null;
    const riderPoint: Point = riderPos ? { lat: riderPos.lat, lng: riderPos.lng } : order.restaurant;

    if (batchedTasks && batchedTasks.length > 1) {
      const route = computeBestRoute(riderPoint, batchedTasks, this.config);
      const dropStop = route.stops.find((stop) => stop.order_id === order.id && stop.type === 'drop');
      if (dropStop) {
        return dropStop.eta_seconds;
      }
    }

    if (order.status === 'READY') {
      const riderToRestaurant = travelSeconds(riderPoint, order.restaurant, this.config);
      const remainingPrep = this.remainingPrepSeconds(order.acceptedAt, now.getTime());
      return Math.max(riderToRestaurant, remainingPrep) + this.config.stopServiceSeconds + restaurantToDrop;
    }

    return travelSeconds(riderPoint, order.drop, this.config);
  }

  estimateFromRiderPoint(
    status: string,
    riderPoint: Point,
    restaurant: Point,
    drop: Point,
    acceptedAtMs: number | null,
    nowMs: number = Date.now(),
  ): number {
    if (status === 'DELIVERED' || status === 'CANCELLED') {
      return 0;
    }
    if (status === 'PICKED_UP') {
      return travelSeconds(riderPoint, drop, this.config);
    }
    const riderToRestaurant = travelSeconds(riderPoint, restaurant, this.config);
    const remainingPrep = this.remainingPrepSeconds(
      acceptedAtMs === null ? null : new Date(acceptedAtMs),
      nowMs,
    );
    const restaurantToDrop = travelSeconds(restaurant, drop, this.config);
    return Math.max(riderToRestaurant, remainingPrep) + this.config.stopServiceSeconds + restaurantToDrop;
  }
}
