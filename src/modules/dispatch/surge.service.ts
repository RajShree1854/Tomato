import type { Pool } from 'pg';
import { zoneCenter, zoneIdForPoint, type Point } from '../../shared/geo.js';
import type { LocationStore } from '../riders/locationStore.js';

export interface ZoneSurgeStatus {
  zone_id: string;
  center: Point;
  waiting_orders: number;
  free_slots: number;
  online_riders: number;
  surge_active: boolean;
  radius_steps_km: number[];
  batching_active: boolean;
}

const DEFAULT_RADIUS_STEPS = [3, 5, 8];
const SURGE_RADIUS_STEPS = [5, 8, 12];
const SURGE_CACHE_TTL_MS = 2000;

export class SurgeService {
  private cachedZones: ZoneSurgeStatus[] | null = null;
  private cacheExpiresAtMs = 0;
  private inflight: Promise<ZoneSurgeStatus[]> | null = null;

  constructor(
    private readonly pool: Pool,
    private readonly locationStore: LocationStore,
    private readonly defaultBatchingEnabled: boolean,
  ) {}

  async getAllZones(now: Date = new Date()): Promise<ZoneSurgeStatus[]> {
    const nowMs = now.getTime();
    if (this.cachedZones !== null && nowMs < this.cacheExpiresAtMs) {
      return this.cachedZones;
    }
    if (this.inflight !== null) {
      return this.inflight;
    }

    this.inflight = this.computeZones(now).then(
      (zones) => {
        this.cachedZones = zones;
        this.cacheExpiresAtMs = Date.now() + SURGE_CACHE_TTL_MS;
        this.inflight = null;
        return zones;
      },
      (error: unknown) => {
        this.inflight = null;
        throw error;
      },
    );

    return this.inflight;
  }

  private async computeZones(now: Date): Promise<ZoneSurgeStatus[]> {
    const waitingResult = await this.pool.query<{ lat: number; lng: number }>(
      `SELECT u.lat, u.lng
       FROM orders o
       JOIN users u ON u.id = o.restaurant_id
       WHERE o.status = 'READY' AND o.rider_id IS NULL`,
    );

    const onlineRiders = await this.locationStore.getAllOnline(now);
    const riderIds = onlineRiders.map((rider) => rider.riderId);

    const freeSlotsByRider = new Map<string, number>();
    if (riderIds.length > 0) {
      const slotsResult = await this.pool.query<{
        user_id: string;
        free_slots: number;
      }>(
        `SELECT user_id, GREATEST(0, capacity - active_count - reserved_count) AS free_slots
         FROM riders
         WHERE user_id = ANY($1::uuid[])`,
        [riderIds],
      );
      for (const row of slotsResult.rows) {
        freeSlotsByRider.set(row.user_id, Number(row.free_slots));
      }
    }

    const buckets = new Map<
      string,
      { waiting: number; freeSlots: number; onlineRiders: number }
    >();

    const ensureBucket = (zoneId: string) => {
      let bucket = buckets.get(zoneId);
      if (!bucket) {
        bucket = { waiting: 0, freeSlots: 0, onlineRiders: 0 };
        buckets.set(zoneId, bucket);
      }
      return bucket;
    };

    for (const row of waitingResult.rows) {
      const zone = ensureBucket(zoneIdForPoint({ lat: row.lat, lng: row.lng }));
      zone.waiting += 1;
    }

    for (const rider of onlineRiders) {
      const zone = ensureBucket(zoneIdForPoint(rider.point));
      zone.onlineRiders += 1;
      zone.freeSlots += freeSlotsByRider.get(rider.riderId) ?? 0;
    }

    const zones: ZoneSurgeStatus[] = [];
    for (const [zoneId, bucket] of buckets) {
      const surgeActive = bucket.waiting > bucket.freeSlots;
      zones.push({
        zone_id: zoneId,
        center: zoneCenter(zoneId),
        waiting_orders: bucket.waiting,
        free_slots: bucket.freeSlots,
        online_riders: bucket.onlineRiders,
        surge_active: surgeActive,
        radius_steps_km: surgeActive ? [...SURGE_RADIUS_STEPS] : [...DEFAULT_RADIUS_STEPS],
        batching_active: surgeActive || this.defaultBatchingEnabled,
      });
    }

    zones.sort((a, b) => Number(b.surge_active) - Number(a.surge_active) || b.waiting_orders - a.waiting_orders);
    return zones;
  }

  async getZoneStatus(point: Point, now: Date = new Date()): Promise<ZoneSurgeStatus> {
    const targetZoneId = zoneIdForPoint(point);
    const zones = await this.getAllZones(now);
    const match = zones.find((zone) => zone.zone_id === targetZoneId);
    if (match) {
      return match;
    }
    return {
      zone_id: targetZoneId,
      center: zoneCenter(targetZoneId),
      waiting_orders: 0,
      free_slots: 0,
      online_riders: 0,
      surge_active: false,
      radius_steps_km: [...DEFAULT_RADIUS_STEPS],
      batching_active: this.defaultBatchingEnabled,
    };
  }
}
