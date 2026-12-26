import type { Redis } from 'ioredis';
import type { Point } from '../../shared/geo.js';
import type {
  GeoCandidate,
  LocationStore,
  OrderTrackingMeta,
  RiderPosition,
} from './locationStore.js';

const GEO_KEY = 'riders:geo';
const SEEN_KEY = 'riders:seen';
const ORDER_META_TTL_SECONDS = 86_400;

const REMOVE_STALE_LUA = `
local cutoff = tonumber(ARGV[1])
local candidates = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', cutoff)
local removed = {}
for i = 1, #candidates do
  local id = candidates[i]
  local score = tonumber(redis.call('ZSCORE', KEYS[1], id))
  if score ~= nil and score <= cutoff then
    redis.call('ZREM', KEYS[1], id)
    redis.call('ZREM', KEYS[2], id)
    redis.call('EXPIRE', 'rider:' .. id .. ':pos', 600)
    table.insert(removed, id)
  end
end
return removed
`;

function riderPosKey(riderId: string): string {
  return `rider:${riderId}:pos`;
}

function riderOrdersKey(riderId: string): string {
  return `rider:${riderId}:orders`;
}

function orderMetaKey(orderId: string): string {
  return `order:${orderId}:meta`;
}

function parsePositionHash(hash: Record<string, string>): RiderPosition | null {
  const lat = Number(hash['lat']);
  const lng = Number(hash['lng']);
  const atMs = Number(hash['at']);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || !Number.isFinite(atMs)) {
    return null;
  }
  return { lat, lng, atMs };
}

export class RedisLocationStore implements LocationStore {
  constructor(
    private readonly redis: Redis,
    private readonly offlineThresholdSeconds: number,
  ) {}

  async ping(riderId: string, point: Point, at: Date): Promise<string[]> {
    const atMs = at.getTime();
    const pipeline = this.redis.pipeline();
    pipeline.geoadd(GEO_KEY, point.lng, point.lat, riderId);
    pipeline.zadd(SEEN_KEY, atMs, riderId);
    pipeline.hset(riderPosKey(riderId), {
      lat: String(point.lat),
      lng: String(point.lng),
      at: String(atMs),
    });
    pipeline.smembers(riderOrdersKey(riderId));
    const results = await pipeline.exec();
    const membersTuple = results?.[3];
    if (!membersTuple || membersTuple[0]) {
      return [];
    }
    return Array.isArray(membersTuple[1]) ? (membersTuple[1] as string[]) : [];
  }

  async nearby(
    center: Point,
    radiusKm: number,
    limit: number,
    now: Date = new Date(),
  ): Promise<GeoCandidate[]> {
    const raw = (await this.redis.call(
      'GEOSEARCH',
      GEO_KEY,
      'FROMLONLAT',
      String(center.lng),
      String(center.lat),
      'BYRADIUS',
      String(radiusKm),
      'km',
      'ASC',
      'COUNT',
      String(limit),
      'WITHDIST',
      'WITHCOORD',
    )) as Array<[string, string, [string, string]]>;

    if (!Array.isArray(raw) || raw.length === 0) {
      return [];
    }

    const cutoffMs = now.getTime() - this.offlineThresholdSeconds * 1000;
    const ids = raw.map((entry) => entry[0]);
    const scores = await this.redis.zmscore(SEEN_KEY, ...ids);
    const candidates: GeoCandidate[] = [];

    for (let i = 0; i < raw.length; i += 1) {
      const entry = raw[i]!;
      const scoreRaw = scores[i];
      if (scoreRaw === null || scoreRaw === undefined || Number(scoreRaw) < cutoffMs) {
        continue;
      }
      const lng = Number(entry[2][0]);
      const lat = Number(entry[2][1]);
      const distanceKm = Number(entry[1]);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || !Number.isFinite(distanceKm)) {
        continue;
      }
      candidates.push({
        riderId: entry[0],
        point: { lat, lng },
        distanceKm,
      });
    }

    return candidates;
  }

  async getPosition(riderId: string): Promise<RiderPosition | null> {
    const hash = await this.redis.hgetall(riderPosKey(riderId));
    return parsePositionHash(hash);
  }

  async getPositions(riderIds: readonly string[]): Promise<Map<string, RiderPosition>> {
    const map = new Map<string, RiderPosition>();
    if (riderIds.length === 0) {
      return map;
    }
    const pipeline = this.redis.pipeline();
    for (const riderId of riderIds) {
      pipeline.hgetall(riderPosKey(riderId));
    }
    const results = await pipeline.exec();
    for (let i = 0; i < riderIds.length; i += 1) {
      const tuple = results?.[i];
      if (!tuple || tuple[0] || typeof tuple[1] !== 'object' || tuple[1] === null) {
        continue;
      }
      const parsed = parsePositionHash(tuple[1] as Record<string, string>);
      if (parsed) {
        map.set(riderIds[i]!, parsed);
      }
    }
    return map;
  }

  async getAllOnline(now: Date = new Date()): Promise<GeoCandidate[]> {
    const cutoffMs = now.getTime() - this.offlineThresholdSeconds * 1000;
    const ids = await this.redis.zrangebyscore(SEEN_KEY, cutoffMs, '+inf');
    if (ids.length === 0) {
      return [];
    }
    const coords = await this.redis.geopos(GEO_KEY, ...ids);
    const result: GeoCandidate[] = [];
    for (let i = 0; i < ids.length; i += 1) {
      const pair = coords[i];
      if (!pair) {
        continue;
      }
      const lng = Number(pair[0]);
      const lat = Number(pair[1]);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        continue;
      }
      result.push({
        riderId: ids[i]!,
        point: { lat, lng },
        distanceKm: 0,
      });
    }
    return result;
  }

  async removeStale(olderThan: Date): Promise<string[]> {
    const cutoffMs = olderThan.getTime();
    const removed = (await this.redis.eval(
      REMOVE_STALE_LUA,
      2,
      SEEN_KEY,
      GEO_KEY,
      String(cutoffMs),
    )) as string[];
    return Array.isArray(removed) ? removed : [];
  }

  async addOrder(riderId: string, orderId: string): Promise<void> {
    await this.redis.sadd(riderOrdersKey(riderId), orderId);
  }

  async removeOrder(riderId: string, orderId: string): Promise<void> {
    await this.redis.srem(riderOrdersKey(riderId), orderId);
  }

  async getOrders(riderId: string): Promise<string[]> {
    return this.redis.smembers(riderOrdersKey(riderId));
  }

  async setOrderMeta(meta: OrderTrackingMeta): Promise<void> {
    const key = orderMetaKey(meta.orderId);
    const pipeline = this.redis.pipeline();
    pipeline.hset(key, {
      orderId: meta.orderId,
      status: meta.status,
      restaurantLat: String(meta.restaurantLat),
      restaurantLng: String(meta.restaurantLng),
      dropLat: String(meta.dropLat),
      dropLng: String(meta.dropLng),
      acceptedAtMs: meta.acceptedAtMs === null ? '' : String(meta.acceptedAtMs),
    });
    pipeline.expire(key, ORDER_META_TTL_SECONDS);
    await pipeline.exec();
  }

  async getOrderMeta(orderId: string): Promise<OrderTrackingMeta | null> {
    const hash = await this.redis.hgetall(orderMetaKey(orderId));
    const status = hash['status'];
    const restaurantLat = Number(hash['restaurantLat']);
    const restaurantLng = Number(hash['restaurantLng']);
    const dropLat = Number(hash['dropLat']);
    const dropLng = Number(hash['dropLng']);
    if (
      !status ||
      !Number.isFinite(restaurantLat) ||
      !Number.isFinite(restaurantLng) ||
      !Number.isFinite(dropLat) ||
      !Number.isFinite(dropLng)
    ) {
      return null;
    }
    const acceptedRaw = hash['acceptedAtMs'];
    const acceptedAtMs = acceptedRaw && acceptedRaw.length > 0 ? Number(acceptedRaw) : null;
    return {
      orderId,
      status,
      restaurantLat,
      restaurantLng,
      dropLat,
      dropLng,
      acceptedAtMs: acceptedAtMs !== null && Number.isFinite(acceptedAtMs) ? acceptedAtMs : null,
    };
  }

  async deleteOrderMeta(orderId: string): Promise<void> {
    await this.redis.del(orderMetaKey(orderId));
  }
}
