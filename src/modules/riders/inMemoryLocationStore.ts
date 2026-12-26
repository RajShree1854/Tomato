import { haversineKm, type Point } from '../../shared/geo.js';
import type {
  GeoCandidate,
  LocationStore,
  OrderTrackingMeta,
  RiderPosition,
} from './locationStore.js';

export class InMemoryLocationStore implements LocationStore {
  private readonly positions = new Map<string, RiderPosition>();
  private readonly seenMs = new Map<string, number>();
  private readonly ordersByRider = new Map<string, Set<string>>();
  private readonly orderMeta = new Map<string, OrderTrackingMeta>();

  constructor(private readonly offlineThresholdSeconds: number) {}

  async ping(riderId: string, point: Point, at: Date): Promise<string[]> {
    const atMs = at.getTime();
    this.positions.set(riderId, {
      lat: point.lat,
      lng: point.lng,
      atMs,
    });
    this.seenMs.set(riderId, atMs);
    return [...(this.ordersByRider.get(riderId) ?? [])];
  }

  async nearby(
    center: Point,
    radiusKm: number,
    limit: number,
    now: Date = new Date(),
  ): Promise<GeoCandidate[]> {
    const cutoffMs = now.getTime() - this.offlineThresholdSeconds * 1000;
    const candidates: GeoCandidate[] = [];
    for (const [riderId, seenAt] of this.seenMs) {
      if (seenAt < cutoffMs) {
        continue;
      }
      const pos = this.positions.get(riderId);
      if (!pos) {
        continue;
      }
      const distanceKm = haversineKm(center, { lat: pos.lat, lng: pos.lng });
      if (distanceKm <= radiusKm) {
        candidates.push({
          riderId,
          point: { lat: pos.lat, lng: pos.lng },
          distanceKm,
        });
      }
    }
    candidates.sort((a, b) => a.distanceKm - b.distanceKm);
    return candidates.slice(0, limit);
  }

  async getPosition(riderId: string): Promise<RiderPosition | null> {
    return this.positions.get(riderId) ?? null;
  }

  async getPositions(riderIds: readonly string[]): Promise<Map<string, RiderPosition>> {
    const map = new Map<string, RiderPosition>();
    for (const riderId of riderIds) {
      const pos = this.positions.get(riderId);
      if (pos) {
        map.set(riderId, pos);
      }
    }
    return map;
  }

  async getAllOnline(now: Date = new Date()): Promise<GeoCandidate[]> {
    const cutoffMs = now.getTime() - this.offlineThresholdSeconds * 1000;
    const online: GeoCandidate[] = [];
    for (const [riderId, seenAt] of this.seenMs) {
      if (seenAt < cutoffMs) {
        continue;
      }
      const pos = this.positions.get(riderId);
      if (pos) {
        online.push({
          riderId,
          point: { lat: pos.lat, lng: pos.lng },
          distanceKm: 0,
        });
      }
    }
    return online;
  }

  async removeStale(olderThan: Date): Promise<string[]> {
    const cutoffMs = olderThan.getTime();
    const removed: string[] = [];
    for (const [riderId, seenAt] of this.seenMs) {
      if (seenAt <= cutoffMs) {
        this.seenMs.delete(riderId);
        removed.push(riderId);
      }
    }
    return removed;
  }

  async addOrder(riderId: string, orderId: string): Promise<void> {
    let set = this.ordersByRider.get(riderId);
    if (!set) {
      set = new Set<string>();
      this.ordersByRider.set(riderId, set);
    }
    set.add(orderId);
  }

  async removeOrder(riderId: string, orderId: string): Promise<void> {
    const set = this.ordersByRider.get(riderId);
    if (!set) {
      return;
    }
    set.delete(orderId);
    if (set.size === 0) {
      this.ordersByRider.delete(riderId);
    }
  }

  async getOrders(riderId: string): Promise<string[]> {
    return [...(this.ordersByRider.get(riderId) ?? [])];
  }

  async setOrderMeta(meta: OrderTrackingMeta): Promise<void> {
    this.orderMeta.set(meta.orderId, meta);
  }

  async getOrderMeta(orderId: string): Promise<OrderTrackingMeta | null> {
    return this.orderMeta.get(orderId) ?? null;
  }

  async deleteOrderMeta(orderId: string): Promise<void> {
    this.orderMeta.delete(orderId);
  }
}
