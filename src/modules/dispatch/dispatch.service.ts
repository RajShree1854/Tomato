import type { Pool } from 'pg';
import { isUniqueViolation, withTransaction } from '../../shared/db.js';
import type { DispatchQueue } from '../../shared/queue.js';
import type { OrdersRepository } from '../orders/orders.repository.js';
import type { GeoCandidate, LocationStore } from '../riders/locationStore.js';
import type { TrackingPublisher } from '../tracking/tracking.hub.js';
import type { DispatchRepository } from './dispatch.repository.js';
import type { CandidateRanker, DispatchCandidate } from './rankers.js';
import type { SurgeService } from './surge.service.js';

export type ReleaseOutcome = 'EXPIRED' | 'DECLINED' | 'REVOKED';

export interface ReleaseOfferResult {
  released: boolean;
  offerId: string;
  orderId: string | null;
  riderId: string | null;
  orderStillWaiting: boolean;
}

export interface RevokeAssignmentResult {
  revoked: boolean;
  orderId: string;
  riderId: string | null;
}

export interface DispatchAttemptResult {
  offered: boolean;
  offerId?: string;
  riderId?: string;
  round?: number;
  retryScheduled?: boolean;
}

const RETRY_DELAY_MS = 5000;
const NEARBY_LIMIT = 200;

export class DispatchService {
  constructor(
    private readonly pool: Pool,
    private readonly dispatchRepo: DispatchRepository,
    private readonly ordersRepo: OrdersRepository,
    private readonly locationStore: LocationStore,
    private readonly nearestRanker: CandidateRanker,
    private readonly batchingRanker: CandidateRanker,
    private readonly surgeService: SurgeService,
    private readonly dispatchQueue: DispatchQueue,
    private readonly trackingPublisher: TrackingPublisher,
    private readonly offerTtlSeconds: number,
    private readonly offlineThresholdSeconds: number,
    private readonly revokeOfflineSeconds: number,
  ) {}

  private async reserveAndOffer(
    orderId: string,
    riderId: string,
    round: number,
  ): Promise<{ offerId: string } | { stop: true } | { riderFull: true }> {
    try {
      return await withTransaction(this.pool, async (client) => {
        const orderResult = await client.query<{ status: string; rider_id: string | null }>(
          `SELECT status, rider_id FROM orders WHERE id = $1 FOR UPDATE`,
          [orderId],
        );
        const order = orderResult.rows[0];
        if (!order || order.status !== 'READY' || order.rider_id !== null) {
          return { stop: true as const };
        }

        const liveOffer = await client.query(
          `SELECT 1 FROM offers WHERE order_id = $1 AND status IN ('PENDING', 'ACCEPTED') LIMIT 1`,
          [orderId],
        );
        if ((liveOffer.rowCount ?? 0) > 0) {
          return { stop: true as const };
        }

        const reserved = await client.query(
          `UPDATE riders
           SET reserved_count = reserved_count + 1
           WHERE user_id = $1 AND active_count + reserved_count < capacity`,
          [riderId],
        );
        if (reserved.rowCount !== 1) {
          return { riderFull: true as const };
        }

        const offerResult = await client.query<{ id: string }>(
          `INSERT INTO offers (order_id, rider_id, round, expires_at)
           VALUES ($1, $2, $3, now() + ($4::int * interval '1 second'))
           RETURNING id`,
          [orderId, riderId, round, this.offerTtlSeconds],
        );
        const offerId = offerResult.rows[0]!.id;

        await this.ordersRepo.recordEvent(client, orderId, 'OFFER_CREATED', null, {
          offer_id: offerId,
          rider_id: riderId,
          round,
        });

        return { offerId };
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        return { stop: true };
      }
      throw error;
    }
  }

  private async loadCandidates(
    geoCandidates: readonly GeoCandidate[],
    batchingActive: boolean,
    excludedRiders?: ReadonlySet<string>,
  ): Promise<{ candidates: DispatchCandidate[]; sawFreeExcluded: boolean }> {
    const ids = geoCandidates.map((entry) => entry.riderId);
    const [capacities, tasksByRider] = await Promise.all([
      this.dispatchRepo.getRiderCapacityStates(ids),
      batchingActive ? this.dispatchRepo.getExistingTasksForRiders(ids) : Promise.resolve(new Map()),
    ]);

    const candidates: DispatchCandidate[] = [];
    let sawFreeExcluded = false;

    for (const geo of geoCandidates) {
      const cap = capacities.get(geo.riderId);
      if (!cap) {
        continue;
      }
      const hasFreeSlot = cap.active_count + cap.reserved_count < cap.capacity;
      if (excludedRiders?.has(geo.riderId)) {
        if (hasFreeSlot) {
          sawFreeExcluded = true;
        }
        continue;
      }
      if (!hasFreeSlot) {
        continue;
      }
      candidates.push({
        riderId: geo.riderId,
        point: geo.point,
        distanceKm: geo.distanceKm,
        capacity: cap.capacity,
        activeCount: cap.active_count,
        reservedCount: cap.reserved_count,
        existingTasks: tasksByRider.get(geo.riderId) ?? [],
      });
    }

    return { candidates, sawFreeExcluded };
  }

  private async tryCandidates(
    orderId: string,
    round: number,
    ranked: readonly DispatchCandidate[],
  ): Promise<DispatchAttemptResult | null> {
    for (const candidate of ranked) {
      const result = await this.reserveAndOffer(orderId, candidate.riderId, round);
      if ('stop' in result) {
        return { offered: false };
      }
      if ('offerId' in result) {
        await this.dispatchQueue.enqueueExpireOffer(
          result.offerId,
          orderId,
          this.offerTtlSeconds * 1000,
        );
        return {
          offered: true,
          offerId: result.offerId,
          riderId: candidate.riderId,
          round,
        };
      }
    }
    return null;
  }

  async dispatch(orderId: string, scheduleRetryOnEmpty = true): Promise<DispatchAttemptResult> {
    const order = await this.dispatchRepo.getDispatchableOrder(orderId);
    if (!order || order.status !== 'READY' || order.rider_id !== null) {
      return { offered: false };
    }
    if (await this.dispatchRepo.hasLiveOffer(orderId)) {
      return { offered: false };
    }

    const restaurantPoint = { lat: order.restaurant_lat, lng: order.restaurant_lng };
    const dropPoint = { lat: order.drop_lat, lng: order.drop_lng };
    const surge = await this.surgeService.getZoneStatus(restaurantPoint);
    const ranker = surge.batching_active ? this.batchingRanker : this.nearestRanker;
    const { currentRound, offeredRiders } = await this.dispatchRepo.getOfferRoundState(orderId);
    const summary = { id: order.id, restaurant: restaurantPoint, drop: dropPoint };

    let sawFreeAlreadyOffered = false;

    for (const radiusKm of surge.radius_steps_km) {
      const geoCandidates = await this.locationStore.nearby(restaurantPoint, radiusKm, NEARBY_LIMIT);
      if (geoCandidates.length === 0) {
        continue;
      }

      const loaded = await this.loadCandidates(geoCandidates, surge.batching_active, offeredRiders);
      if (loaded.sawFreeExcluded) {
        sawFreeAlreadyOffered = true;
      }

      const attempt = await this.tryCandidates(
        orderId,
        currentRound,
        ranker.rank(summary, loaded.candidates),
      );
      if (attempt) {
        return attempt;
      }
    }

    if (sawFreeAlreadyOffered) {
      const nextRound = currentRound + 1;
      const maxRadius = surge.radius_steps_km[surge.radius_steps_km.length - 1] ?? 8;
      const geoCandidates = await this.locationStore.nearby(restaurantPoint, maxRadius, NEARBY_LIMIT);
      const loaded = await this.loadCandidates(geoCandidates, surge.batching_active);
      const attempt = await this.tryCandidates(
        orderId,
        nextRound,
        ranker.rank(summary, loaded.candidates),
      );
      if (attempt) {
        return attempt;
      }
    }

    if (scheduleRetryOnEmpty) {
      await this.dispatchQueue.enqueueDispatchOrder(orderId, RETRY_DELAY_MS);
      return { offered: false, retryScheduled: true };
    }
    return { offered: false };
  }

  async releaseOffer(
    offerId: string,
    outcome: ReleaseOutcome,
    actorId: string | null = null,
    riderIdConstraint?: string,
  ): Promise<ReleaseOfferResult> {
    const result = await withTransaction(this.pool, async (client) => {
      const lookup = await client.query<{ order_id: string; rider_id: string }>(
        riderIdConstraint
          ? `SELECT order_id, rider_id FROM offers WHERE id = $1 AND rider_id = $2`
          : `SELECT order_id, rider_id FROM offers WHERE id = $1`,
        riderIdConstraint ? [offerId, riderIdConstraint] : [offerId],
      );
      const ref = lookup.rows[0];
      if (!ref) {
        return {
          released: false,
          offerId,
          orderId: null,
          riderId: null,
          orderStillWaiting: false,
        };
      }

      const orderResult = await client.query<{ status: string; rider_id: string | null }>(
        `SELECT status, rider_id FROM orders WHERE id = $1 FOR UPDATE`,
        [ref.order_id],
      );
      const order = orderResult.rows[0];

      await client.query(`SELECT 1 FROM riders WHERE user_id = $1 FOR UPDATE`, [ref.rider_id]);

      const offerResult = await client.query<{ status: string }>(
        `SELECT status FROM offers WHERE id = $1 FOR UPDATE`,
        [offerId],
      );
      const offer = offerResult.rows[0];
      if (!offer || offer.status !== 'PENDING') {
        return {
          released: false,
          offerId,
          orderId: ref.order_id,
          riderId: ref.rider_id,
          orderStillWaiting: false,
        };
      }

      const updated = await client.query(
        outcome === 'EXPIRED'
          ? `UPDATE offers SET status = 'EXPIRED'
             WHERE id = $1 AND status = 'PENDING' AND expires_at <= now()`
          : `UPDATE offers SET status = $2::text
             WHERE id = $1 AND status = 'PENDING'`,
        outcome === 'EXPIRED' ? [offerId] : [offerId, outcome],
      );

      if (updated.rowCount !== 1) {
        return {
          released: false,
          offerId,
          orderId: ref.order_id,
          riderId: ref.rider_id,
          orderStillWaiting: false,
        };
      }

      await client.query(
        `UPDATE riders SET reserved_count = reserved_count - 1
         WHERE user_id = $1 AND reserved_count > 0`,
        [ref.rider_id],
      );

      await this.ordersRepo.recordEvent(client, ref.order_id, `OFFER_${outcome}`, actorId, {
        offer_id: offerId,
        rider_id: ref.rider_id,
      });

      const orderStillWaiting = Boolean(order && order.status === 'READY' && order.rider_id === null);
      return {
        released: true,
        offerId,
        orderId: ref.order_id,
        riderId: ref.rider_id,
        orderStillWaiting,
      };
    });

    return result;
  }

  async revokeAssignment(
    orderId: string,
    reason: string,
    actorId: string | null = null,
  ): Promise<RevokeAssignmentResult> {
    const result = await withTransaction(this.pool, async (client) => {
      const orderResult = await client.query<{ status: string; rider_id: string | null }>(
        `SELECT status, rider_id FROM orders WHERE id = $1 FOR UPDATE`,
        [orderId],
      );
      const order = orderResult.rows[0];
      if (!order || order.status !== 'READY' || !order.rider_id) {
        return { revoked: false, orderId, riderId: null };
      }

      await client.query(`SELECT 1 FROM riders WHERE user_id = $1 FOR UPDATE`, [order.rider_id]);

      const offerResult = await client.query<{ id: string }>(
        `SELECT id FROM offers
         WHERE order_id = $1 AND rider_id = $2 AND status = 'ACCEPTED'
         FOR UPDATE`,
        [orderId, order.rider_id],
      );
      const offer = offerResult.rows[0];
      if (!offer) {
        return { revoked: false, orderId, riderId: null };
      }

      const revokedOffer = await client.query(
        `UPDATE offers SET status = 'REVOKED' WHERE id = $1 AND status = 'ACCEPTED'`,
        [offer.id],
      );
      if (revokedOffer.rowCount !== 1) {
        return { revoked: false, orderId, riderId: null };
      }

      await client.query(
        `UPDATE orders SET rider_id = NULL WHERE id = $1 AND status = 'READY' AND rider_id = $2`,
        [orderId, order.rider_id],
      );

      await client.query(
        `UPDATE riders SET active_count = active_count - 1
         WHERE user_id = $1 AND active_count > 0`,
        [order.rider_id],
      );

      await this.ordersRepo.recordEvent(client, orderId, 'ASSIGNMENT_REVOKED', actorId, {
        offer_id: offer.id,
        rider_id: order.rider_id,
        reason,
      });

      return { revoked: true, orderId, riderId: order.rider_id };
    });

    if (result.revoked && result.riderId) {
      await this.locationStore.removeOrder(result.riderId, orderId).catch(() => undefined);
      await this.trackingPublisher
        .publish(orderId, {
          event: 'status',
          data: {
            order_id: orderId,
            status: 'READY',
            rider_id: null,
            reason,
          },
        })
        .catch(() => undefined);
      await this.dispatchQueue.enqueueDispatchOrder(orderId);
    }

    return result;
  }

  async dispatchWaiting(): Promise<number> {
    const waitingIds = await this.dispatchRepo.getWaitingOrderIds(100);
    let offeredCount = 0;
    for (const orderId of waitingIds) {
      const result = await this.dispatch(orderId, false);
      if (result.offered) {
        offeredCount += 1;
      }
    }
    return offeredCount;
  }

  async reconcile(): Promise<{ expired: number; dispatched: number }> {
    const overdueIds = await this.dispatchRepo.getOverduePendingOfferIds(200);
    let expired = 0;
    for (const offerId of overdueIds) {
      const released = await this.releaseOffer(offerId, 'EXPIRED');
      if (released.released) {
        expired += 1;
        if (released.orderStillWaiting && released.orderId) {
          await this.dispatchQueue.enqueueDispatchOrder(released.orderId);
        }
      }
    }

    const waitingIds = await this.dispatchRepo.getWaitingOrderIds(50);
    for (const orderId of waitingIds) {
      await this.dispatchQueue.enqueueDispatchOrder(orderId);
    }
    return { expired, dispatched: waitingIds.length };
  }

  async sweepOffline(now: Date = new Date()): Promise<{ offlineRiders: number; revokedOffers: number; revokedAssignments: number }> {
    const staleCutoff = new Date(now.getTime() - this.offlineThresholdSeconds * 1000);
    const removedRiderIds = await this.locationStore.removeStale(staleCutoff);
    let revokedOffers = 0;

    if (removedRiderIds.length > 0) {
      const pendingOffers = await this.dispatchRepo.getPendingOffersForRiders(removedRiderIds);
      for (const offer of pendingOffers) {
        const released = await this.releaseOffer(offer.id, 'REVOKED');
        if (released.released) {
          revokedOffers += 1;
          if (released.orderStillWaiting && released.orderId) {
            await this.dispatchQueue.enqueueDispatchOrder(released.orderId);
          }
        }
      }
    }

    const assignedOrders = await this.dispatchRepo.getAssignedReadyOrders();
    const revokeCutoffMs = now.getTime() - this.revokeOfflineSeconds * 1000;
    let revokedAssignments = 0;

    if (assignedOrders.length > 0) {
      const riderIds = [...new Set(assignedOrders.map((row) => row.rider_id))];
      const positions = await this.locationStore.getPositions(riderIds);
      for (const order of assignedOrders) {
        const pos = positions.get(order.rider_id);
        const lastSeenMs = pos ? pos.atMs : order.accepted_at.getTime();
        if (lastSeenMs <= revokeCutoffMs) {
          const result = await this.revokeAssignment(order.id, 'RIDER_OFFLINE');
          if (result.revoked) {
            revokedAssignments += 1;
          }
        }
      }
    }

    return {
      offlineRiders: removedRiderIds.length,
      revokedOffers,
      revokedAssignments,
    };
  }
}
