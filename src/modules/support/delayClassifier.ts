import type { OrderStatus, PaymentStatus } from '../orders/stateMachine.js';

export type DelayReason =
  | 'RIDER_OFFLINE'
  | 'PAYMENT_PENDING'
  | 'RESTAURANT_NOT_ACCEPTED'
  | 'SLOW_PREPARATION'
  | 'NO_RIDER_AVAILABLE'
  | 'OFFERS_UNANSWERED'
  | 'SLOW_PICKUP'
  | 'SLOW_DELIVERY'
  | 'ON_TIME';

export interface DelayClassification {
  reason: DelayReason;
  detail: string;
}

export interface DelayFacts {
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  riderId: string | null;
  riderLastSeenMs: number | null;
  hasLivePendingOffer: boolean;
  expiredOffersCount: number;
  createdAtMs: number;
  paidAtMs: number | null;
  acceptedAtMs: number | null;
  readyAtMs: number | null;
  offerAcceptedAtMs: number | null;
  pickedUpAtMs: number | null;
  pickupEtaSeconds: number | null;
  offlineThresholdSeconds: number;
  nowMs: number;
}

const MINUTE_MS = 60_000;

export function classifyDelay(facts: DelayFacts): DelayClassification {
  if (facts.status === 'DELIVERED') {
    return { reason: 'ON_TIME', detail: 'Order has been delivered' };
  }
  if (facts.status === 'CANCELLED') {
    return { reason: 'ON_TIME', detail: 'Order was cancelled' };
  }

  if (
    facts.riderId !== null &&
    (facts.status === 'READY' || facts.status === 'PICKED_UP') &&
    (facts.riderLastSeenMs === null ||
      facts.nowMs - facts.riderLastSeenMs > facts.offlineThresholdSeconds * 1000)
  ) {
    return {
      reason: 'RIDER_OFFLINE',
      detail: 'Assigned rider has not sent a recent location ping',
    };
  }

  if (
    facts.paymentStatus === 'PENDING' &&
    facts.status === 'PLACED' &&
    facts.nowMs - facts.createdAtMs > 2 * MINUTE_MS
  ) {
    return {
      reason: 'PAYMENT_PENDING',
      detail: 'Payment has been pending for over 2 minutes',
    };
  }

  if (
    facts.paymentStatus === 'PAID' &&
    facts.status === 'PLACED' &&
    facts.paidAtMs !== null &&
    facts.nowMs - facts.paidAtMs > 3 * MINUTE_MS
  ) {
    return {
      reason: 'RESTAURANT_NOT_ACCEPTED',
      detail: 'Order has been paid for over 3 minutes without restaurant acceptance',
    };
  }

  if (
    facts.status === 'ACCEPTED' &&
    facts.acceptedAtMs !== null &&
    facts.nowMs - facts.acceptedAtMs > 20 * MINUTE_MS
  ) {
    return {
      reason: 'SLOW_PREPARATION',
      detail: 'Restaurant preparation has exceeded 20 minutes',
    };
  }

  if (
    facts.status === 'READY' &&
    facts.riderId === null &&
    !facts.hasLivePendingOffer &&
    facts.readyAtMs !== null &&
    facts.nowMs - facts.readyAtMs > MINUTE_MS
  ) {
    return {
      reason: 'NO_RIDER_AVAILABLE',
      detail: 'Order has been ready for over 60 seconds with no available rider offer',
    };
  }

  if (facts.status === 'READY' && facts.riderId === null && facts.expiredOffersCount >= 2) {
    return {
      reason: 'OFFERS_UNANSWERED',
      detail: `${facts.expiredOffersCount} rider offers expired without acceptance`,
    };
  }

  if (
    facts.status === 'READY' &&
    facts.riderId !== null &&
    facts.offerAcceptedAtMs !== null &&
    facts.nowMs - facts.offerAcceptedAtMs > 10 * MINUTE_MS
  ) {
    return {
      reason: 'SLOW_PICKUP',
      detail: 'Rider has been assigned for over 10 minutes without pickup',
    };
  }

  if (
    facts.status === 'PICKED_UP' &&
    facts.pickedUpAtMs !== null &&
    facts.pickupEtaSeconds !== null &&
    facts.nowMs - facts.pickedUpAtMs > (facts.pickupEtaSeconds + 300) * 1000
  ) {
    return {
      reason: 'SLOW_DELIVERY',
      detail: 'Delivery is more than 5 minutes past the pickup ETA',
    };
  }

  return { reason: 'ON_TIME', detail: 'Order is progressing within expected thresholds' };
}
