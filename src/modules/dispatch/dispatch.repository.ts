import type { Pool } from 'pg';
import type { RiderExistingTask } from './rankers.js';

export interface DispatchableOrder {
  id: string;
  status: string;
  rider_id: string | null;
  restaurant_lat: number;
  restaurant_lng: number;
  drop_lat: number;
  drop_lng: number;
}

export interface RiderCapacityState {
  user_id: string;
  capacity: number;
  active_count: number;
  reserved_count: number;
}

export class DispatchRepository {
  constructor(private readonly pool: Pool) {}

  async getDispatchableOrder(orderId: string): Promise<DispatchableOrder | null> {
    const result = await this.pool.query<DispatchableOrder>(
      `SELECT o.id, o.status, o.rider_id, o.drop_lat, o.drop_lng,
              u.lat AS restaurant_lat, u.lng AS restaurant_lng
       FROM orders o
       JOIN users u ON u.id = o.restaurant_id
       WHERE o.id = $1`,
      [orderId],
    );
    return result.rows[0] ?? null;
  }

  async hasLiveOffer(orderId: string): Promise<boolean> {
    const result = await this.pool.query(
      `SELECT 1 FROM offers WHERE order_id = $1 AND status IN ('PENDING', 'ACCEPTED') LIMIT 1`,
      [orderId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async getOfferRoundState(orderId: string): Promise<{ currentRound: number; offeredRiders: Set<string> }> {
    const maxResult = await this.pool.query<{ max_round: number }>(
      `SELECT COALESCE(MAX(round), 1) AS max_round FROM offers WHERE order_id = $1`,
      [orderId],
    );
    const currentRound = Number(maxResult.rows[0]?.max_round ?? 1);
    const ridersResult = await this.pool.query<{ rider_id: string }>(
      `SELECT rider_id FROM offers WHERE order_id = $1 AND round = $2`,
      [orderId, currentRound],
    );
    return {
      currentRound,
      offeredRiders: new Set(ridersResult.rows.map((row) => row.rider_id)),
    };
  }

  async getRiderCapacityStates(
    riderIds: readonly string[],
  ): Promise<Map<string, RiderCapacityState>> {
    const map = new Map<string, RiderCapacityState>();
    if (riderIds.length === 0) {
      return map;
    }
    const result = await this.pool.query<RiderCapacityState>(
      `SELECT user_id, capacity, active_count, reserved_count
       FROM riders
       WHERE user_id = ANY($1::uuid[])`,
      [riderIds],
    );
    for (const row of result.rows) {
      map.set(row.user_id, {
        user_id: row.user_id,
        capacity: Number(row.capacity),
        active_count: Number(row.active_count),
        reserved_count: Number(row.reserved_count),
      });
    }
    return map;
  }

  async getExistingTasksForRiders(
    riderIds: readonly string[],
  ): Promise<Map<string, RiderExistingTask[]>> {
    const map = new Map<string, RiderExistingTask[]>();
    if (riderIds.length === 0) {
      return map;
    }
    const result = await this.pool.query<{
      rider_id: string;
      id: string;
      status: 'READY' | 'PICKED_UP';
      drop_lat: number;
      drop_lng: number;
      restaurant_lat: number;
      restaurant_lng: number;
    }>(
      `SELECT o.rider_id, o.id, o.status, o.drop_lat, o.drop_lng,
              u.lat AS restaurant_lat, u.lng AS restaurant_lng
       FROM orders o
       JOIN users u ON u.id = o.restaurant_id
       WHERE o.rider_id = ANY($1::uuid[]) AND o.status IN ('READY', 'PICKED_UP')`,
      [riderIds],
    );
    for (const row of result.rows) {
      let list = map.get(row.rider_id);
      if (!list) {
        list = [];
        map.set(row.rider_id, list);
      }
      list.push({
        orderId: row.id,
        status: row.status,
        restaurant: { lat: row.restaurant_lat, lng: row.restaurant_lng },
        drop: { lat: row.drop_lat, lng: row.drop_lng },
      });
    }
    return map;
  }

  async getOverduePendingOfferIds(limit = 200): Promise<string[]> {
    const result = await this.pool.query<{ id: string }>(
      `SELECT id FROM offers
       WHERE status = 'PENDING' AND expires_at <= now()
       ORDER BY expires_at ASC
       LIMIT $1`,
      [limit],
    );
    return result.rows.map((row) => row.id);
  }

  async getWaitingOrderIds(limit = 100): Promise<string[]> {
    const result = await this.pool.query<{ id: string }>(
      `SELECT o.id
       FROM orders o
       WHERE o.status = 'READY'
         AND o.rider_id IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM offers f
           WHERE f.order_id = o.id AND f.status IN ('PENDING', 'ACCEPTED')
         )
       ORDER BY o.ready_at ASC NULLS LAST, o.created_at ASC
       LIMIT $1`,
      [limit],
    );
    return result.rows.map((row) => row.id);
  }

  async getPendingOffersForRiders(riderIds: readonly string[]): Promise<Array<{ id: string; order_id: string }>> {
    if (riderIds.length === 0) {
      return [];
    }
    const result = await this.pool.query<{ id: string; order_id: string }>(
      `SELECT id, order_id FROM offers
       WHERE rider_id = ANY($1::uuid[]) AND status = 'PENDING'`,
      [riderIds],
    );
    return result.rows;
  }

  async getAssignedReadyOrders(): Promise<Array<{ id: string; rider_id: string; accepted_at: Date }>> {
    const result = await this.pool.query<{ id: string; rider_id: string; accepted_at: Date }>(
      `SELECT o.id, o.rider_id, COALESCE(e.accepted_at, o.ready_at, o.created_at) AS accepted_at
       FROM orders o
       LEFT JOIN LATERAL (
         SELECT at AS accepted_at
         FROM order_events
         WHERE order_id = o.id AND type = 'OFFER_ACCEPTED'
         ORDER BY at DESC
         LIMIT 1
       ) e ON true
       WHERE o.status = 'READY' AND o.rider_id IS NOT NULL`,
    );
    return result.rows;
  }
}
