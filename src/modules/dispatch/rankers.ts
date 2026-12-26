import { computeBestRoute, haversineKm, type Point, type TravelConfig } from '../../shared/geo.js';

export interface DispatchOrderSummary {
  id: string;
  restaurant: Point;
  drop: Point;
}

export interface RiderExistingTask {
  orderId: string;
  status: 'READY' | 'PICKED_UP';
  restaurant: Point;
  drop: Point;
}

export interface DispatchCandidate {
  riderId: string;
  point: Point;
  distanceKm: number;
  capacity: number;
  activeCount: number;
  reservedCount: number;
  existingTasks: RiderExistingTask[];
}

export interface CandidateRanker {
  rank(order: DispatchOrderSummary, riders: readonly DispatchCandidate[]): DispatchCandidate[];
}

export class NearestRanker implements CandidateRanker {
  rank(_order: DispatchOrderSummary, riders: readonly DispatchCandidate[]): DispatchCandidate[] {
    return riders
      .filter((rider) => rider.activeCount + rider.reservedCount < rider.capacity)
      .sort((a, b) => a.distanceKm - b.distanceKm);
  }
}

const MAX_RESTAURANT_GAP_KM = 0.3;
const MAX_DROP_GAP_KM = 1.5;
const MAX_ADDED_SECONDS = 480;

export class BatchingRanker implements CandidateRanker {
  constructor(private readonly travelConfig: TravelConfig) {}

  private canBatch(order: DispatchOrderSummary, rider: DispatchCandidate): number | null {
    if (rider.activeCount !== 1 || rider.reservedCount !== 0 || rider.existingTasks.length !== 1) {
      return null;
    }
    const existing = rider.existingTasks[0];
    if (!existing || existing.status !== 'READY') {
      return null;
    }
    if (haversineKm(existing.restaurant, order.restaurant) > MAX_RESTAURANT_GAP_KM) {
      return null;
    }
    if (haversineKm(existing.drop, order.drop) > MAX_DROP_GAP_KM) {
      return null;
    }

    const solo = computeBestRoute(
      rider.point,
      [
        {
          orderId: existing.orderId,
          pickedUp: false,
          restaurant: existing.restaurant,
          drop: existing.drop,
        },
      ],
      this.travelConfig,
    );

    const batched = computeBestRoute(
      rider.point,
      [
        {
          orderId: existing.orderId,
          pickedUp: false,
          restaurant: existing.restaurant,
          drop: existing.drop,
        },
        {
          orderId: order.id,
          pickedUp: false,
          restaurant: order.restaurant,
          drop: order.drop,
        },
      ],
      this.travelConfig,
    );

    const addedSeconds = batched.totalSeconds - solo.totalSeconds;
    return addedSeconds < MAX_ADDED_SECONDS ? addedSeconds : null;
  }

  rank(order: DispatchOrderSummary, riders: readonly DispatchCandidate[]): DispatchCandidate[] {
    const scored: Array<{ rider: DispatchCandidate; batchScore: number }> = [];
    for (const rider of riders) {
      if (rider.activeCount + rider.reservedCount >= rider.capacity) {
        continue;
      }
      const addedSeconds = this.canBatch(order, rider);
      if (addedSeconds !== null) {
        scored.push({ rider, batchScore: addedSeconds });
        continue;
      }
      if (rider.activeCount === 0 && rider.reservedCount === 0) {
        scored.push({ rider, batchScore: Number.MAX_SAFE_INTEGER });
      }
    }

    scored.sort((a, b) => {
      if (a.batchScore !== b.batchScore) {
        return a.batchScore - b.batchScore;
      }
      return a.rider.distanceKm - b.rider.distanceKm;
    });

    return scored.map((entry) => entry.rider);
  }
}
