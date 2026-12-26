import type { Pool } from 'pg';
import type { SurgeService, ZoneSurgeStatus } from '../dispatch/surge.service.js';
import type { OrderStatus, PaymentStatus } from '../orders/stateMachine.js';
import type { LocationStore } from '../riders/locationStore.js';
import { classifyDelay, type DelayReason } from '../support/delayClassifier.js';

export interface DelayReport {
  counts: Record<DelayReason, number>;
  total_delayed: number;
  orders: Array<{
    order_id: string;
    status: OrderStatus;
    reason: DelayReason;
    detail: string;
    created_at: string;
  }>;
}

export interface OpsStats {
  waiting_orders: number;
  active_orders: number;
  delivered_orders: number;
  cancelled_orders: number;
  pending_offers: number;
  expired_offers: number;
  online_riders: number;
  time_to_assign_p50_ms: number | null;
  time_to_assign_p95_ms: number | null;
}

interface ActiveDelayRow {
  id: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  rider_id: string | null;
  created_at: Date;
  ready_at: Date | null;
  paid_at: Date | null;
  accepted_at: Date | null;
  offer_accepted_at: Date | null;
  picked_up_at: Date | null;
  pickup_eta_seconds: number | null;
  has_live_pending: boolean;
  expired_count: number;
}

export class AdminService {
  constructor(
    private readonly pool: Pool,
    private readonly locationStore: LocationStore,
    private readonly surgeService: SurgeService,
    private readonly offlineThresholdSeconds: number,
  ) {}

  async getDelays(now: Date = new Date()): Promise<DelayReport> {
    const result = await this.pool.query<ActiveDelayRow>(
      `SELECT
         o.id,
         o.status,
         o.payment_status,
         o.rider_id,
         o.created_at,
         o.ready_at,
         pe.paid_at,
         ea.accepted_at,
         eo.offer_accepted_at,
         ep.picked_up_at,
         ep.pickup_eta_seconds,
         COALESCE(of_agg.has_live_pending, false) AS has_live_pending,
         COALESCE(of_agg.expired_count, 0)::int AS expired_count
       FROM orders o
       LEFT JOIN LATERAL (
         SELECT MIN(received_at) AS paid_at
         FROM payment_events
         WHERE order_id = o.id
       ) pe ON true
       LEFT JOIN LATERAL (
         SELECT MAX(at) AS accepted_at
         FROM order_events
         WHERE order_id = o.id AND type = 'STATUS_CHANGED' AND data->>'to' = 'ACCEPTED'
       ) ea ON true
       LEFT JOIN LATERAL (
         SELECT MAX(at) AS offer_accepted_at
         FROM order_events
         WHERE order_id = o.id AND type = 'OFFER_ACCEPTED'
       ) eo ON true
       LEFT JOIN LATERAL (
         SELECT at AS picked_up_at,
                CASE
                  WHEN (data->>'eta_seconds') ~ '^[0-9]+$' THEN (data->>'eta_seconds')::int
                  ELSE NULL
                END AS pickup_eta_seconds
         FROM order_events
         WHERE order_id = o.id AND type = 'STATUS_CHANGED' AND data->>'to' = 'PICKED_UP'
         ORDER BY at DESC
         LIMIT 1
       ) ep ON true
       LEFT JOIN LATERAL (
         SELECT bool_or(status = 'PENDING' AND expires_at > now()) AS has_live_pending,
                COUNT(*) FILTER (WHERE status = 'EXPIRED')::int AS expired_count
         FROM offers
         WHERE order_id = o.id
       ) of_agg ON true
       WHERE o.status NOT IN ('DELIVERED', 'CANCELLED')
       ORDER BY o.created_at ASC`,
    );

    const riderIds = [
      ...new Set(result.rows.map((row) => row.rider_id).filter((id): id is string => id !== null)),
    ];
    const positions = await this.locationStore.getPositions(riderIds);

    const counts: Record<DelayReason, number> = {
      RIDER_OFFLINE: 0,
      PAYMENT_PENDING: 0,
      RESTAURANT_NOT_ACCEPTED: 0,
      SLOW_PREPARATION: 0,
      NO_RIDER_AVAILABLE: 0,
      OFFERS_UNANSWERED: 0,
      SLOW_PICKUP: 0,
      SLOW_DELIVERY: 0,
      ON_TIME: 0,
    };

    const orders: DelayReport['orders'] = [];
    const nowMs = now.getTime();
    let totalDelayed = 0;

    for (const row of result.rows) {
      const pos = row.rider_id ? positions.get(row.rider_id) : undefined;
      const classification = classifyDelay({
        status: row.status,
        paymentStatus: row.payment_status,
        riderId: row.rider_id,
        riderLastSeenMs: pos ? pos.atMs : null,
        hasLivePendingOffer: Boolean(row.has_live_pending),
        expiredOffersCount: Number(row.expired_count),
        createdAtMs: row.created_at.getTime(),
        paidAtMs: row.paid_at ? row.paid_at.getTime() : null,
        acceptedAtMs: row.accepted_at ? row.accepted_at.getTime() : null,
        readyAtMs: row.ready_at ? row.ready_at.getTime() : null,
        offerAcceptedAtMs: row.offer_accepted_at ? row.offer_accepted_at.getTime() : null,
        pickedUpAtMs: row.picked_up_at ? row.picked_up_at.getTime() : null,
        pickupEtaSeconds: row.pickup_eta_seconds,
        offlineThresholdSeconds: this.offlineThresholdSeconds,
        nowMs,
      });

      counts[classification.reason] += 1;
      if (classification.reason !== 'ON_TIME') {
        totalDelayed += 1;
        orders.push({
          order_id: row.id,
          status: row.status,
          reason: classification.reason,
          detail: classification.detail,
          created_at: row.created_at.toISOString(),
        });
      }
    }

    return {
      counts,
      total_delayed: totalDelayed,
      orders,
    };
  }

  async getSurge(): Promise<{ zones: ZoneSurgeStatus[] }> {
    const zones = await this.surgeService.getAllZones();
    return { zones };
  }

  async getStats(): Promise<OpsStats> {
    const [ordersRes, offersRes, latencyRes, onlineRiders] = await Promise.all([
      this.pool.query<{
        waiting_orders: number;
        active_orders: number;
        delivered_orders: number;
        cancelled_orders: number;
      }>(
        `SELECT
           COUNT(*) FILTER (WHERE status = 'READY' AND rider_id IS NULL)::int AS waiting_orders,
           COUNT(*) FILTER (WHERE status NOT IN ('DELIVERED', 'CANCELLED'))::int AS active_orders,
           COUNT(*) FILTER (WHERE status = 'DELIVERED')::int AS delivered_orders,
           COUNT(*) FILTER (WHERE status = 'CANCELLED')::int AS cancelled_orders
         FROM orders`,
      ),
      this.pool.query<{ pending_offers: number; expired_offers: number }>(
        `SELECT
           COUNT(*) FILTER (WHERE status = 'PENDING')::int AS pending_offers,
           COUNT(*) FILTER (WHERE status = 'EXPIRED')::int AS expired_offers
         FROM offers`,
      ),
      this.pool.query<{ p50_ms: number | null; p95_ms: number | null }>(
        `SELECT
           percentile_cont(0.5) WITHIN GROUP (
             ORDER BY EXTRACT(EPOCH FROM (e.at - o.ready_at)) * 1000
           ) AS p50_ms,
           percentile_cont(0.95) WITHIN GROUP (
             ORDER BY EXTRACT(EPOCH FROM (e.at - o.ready_at)) * 1000
           ) AS p95_ms
         FROM order_events e
         JOIN orders o ON o.id = e.order_id
         WHERE e.type = 'OFFER_ACCEPTED' AND o.ready_at IS NOT NULL`,
      ),
      this.locationStore.getAllOnline(),
    ]);

    const orderStats = ordersRes.rows[0];
    const offerStats = offersRes.rows[0];
    const latencyStats = latencyRes.rows[0];

    return {
      waiting_orders: Number(orderStats?.waiting_orders ?? 0),
      active_orders: Number(orderStats?.active_orders ?? 0),
      delivered_orders: Number(orderStats?.delivered_orders ?? 0),
      cancelled_orders: Number(orderStats?.cancelled_orders ?? 0),
      pending_offers: Number(offerStats?.pending_offers ?? 0),
      expired_offers: Number(offerStats?.expired_offers ?? 0),
      online_riders: onlineRiders.length,
      time_to_assign_p50_ms:
        latencyStats?.p50_ms === null || latencyStats?.p50_ms === undefined
          ? null
          : Math.round(Number(latencyStats.p50_ms)),
      time_to_assign_p95_ms:
        latencyStats?.p95_ms === null || latencyStats?.p95_ms === undefined
          ? null
          : Math.round(Number(latencyStats.p95_ms)),
    };
  }
}
