import type { Point } from '../../shared/geo.js';

export interface GeoCandidate {
  riderId: string;
  point: Point;
  distanceKm: number;
}

export interface RiderPosition {
  lat: number;
  lng: number;
  atMs: number;
}

export interface OrderTrackingMeta {
  orderId: string;
  status: string;
  restaurantLat: number;
  restaurantLng: number;
  dropLat: number;
  dropLng: number;
  acceptedAtMs: number | null;
}

export interface LocationStore {
  ping(riderId: string, point: Point, at: Date): Promise<string[]>;
  nearby(center: Point, radiusKm: number, limit: number, now?: Date): Promise<GeoCandidate[]>;
  getPosition(riderId: string): Promise<RiderPosition | null>;
  getPositions(riderIds: readonly string[]): Promise<Map<string, RiderPosition>>;
  getAllOnline(now?: Date): Promise<GeoCandidate[]>;
  removeStale(olderThan: Date): Promise<string[]>;
  addOrder(riderId: string, orderId: string): Promise<void>;
  removeOrder(riderId: string, orderId: string): Promise<void>;
  getOrders(riderId: string): Promise<string[]>;
  setOrderMeta(meta: OrderTrackingMeta): Promise<void>;
  getOrderMeta(orderId: string): Promise<OrderTrackingMeta | null>;
  deleteOrderMeta(orderId: string): Promise<void>;
}
