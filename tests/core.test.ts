import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { BatchingRanker, NearestRanker, type DispatchCandidate } from '../src/modules/dispatch/rankers.js';
import {
  actorMatchesOrder,
  findTransitionRule,
  type OrderStatus,
} from '../src/modules/orders/stateMachine.js';
import { verifyWebhookSignature } from '../src/modules/payments/payments.service.js';
import { InMemoryLocationStore } from '../src/modules/riders/inMemoryLocationStore.js';
import { classifyDelay, type DelayFacts } from '../src/modules/support/delayClassifier.js';
import { hasContradictingStatus } from '../src/modules/support/support.service.js';
import { EtaService } from '../src/modules/tracking/eta.service.js';
import { signAuthToken, verifyAuthToken } from '../src/shared/auth.js';
import { loadConfig } from '../src/shared/config.js';
import { computeBestRoute, haversineKm, zoneIdForPoint } from '../src/shared/geo.js';

const travelConfig = {
  roadFactor: 1.3,
  speedKmh: 20,
  stopServiceSeconds: 120,
};

function makeDelayFacts(overrides: Partial<DelayFacts> = {}): DelayFacts {
  const nowMs = Date.now();
  return {
    status: 'PLACED',
    paymentStatus: 'PAID',
    riderId: null,
    riderLastSeenMs: null,
    hasLivePendingOffer: false,
    expiredOffersCount: 0,
    createdAtMs: nowMs - 10_000,
    paidAtMs: nowMs - 10_000,
    acceptedAtMs: null,
    readyAtMs: null,
    offerAcceptedAtMs: null,
    pickedUpAtMs: null,
    pickupEtaSeconds: null,
    offlineThresholdSeconds: 60,
    nowMs,
    ...overrides,
  };
}

describe('auth and config', () => {
  it('signs and verifies HS256 JWT tokens and rejects bad secrets', async () => {
    const secret = randomBytes(24).toString('hex');
    const otherSecret = randomBytes(24).toString('hex');
    const id = randomUUID();
    const token = await signAuthToken({ sub: id, role: 'rider' }, secret);

    const claims = await verifyAuthToken(token, secret);
    expect(claims).toEqual({ sub: id, role: 'rider' });
    await expect(verifyAuthToken(token, otherSecret)).rejects.toThrow();
  });

  it('requires ADMIN_EMAIL and ADMIN_PASSWORD to be paired', () => {
    const env: NodeJS.ProcessEnv = {
      DATABASE_URL: 'postgres://localhost:5432/tomato_live',
      REDIS_URL: 'redis://localhost:6379',
      JWT_SECRET: randomBytes(24).toString('hex'),
      WEBHOOK_SECRET: randomBytes(16).toString('hex'),
      ADMIN_EMAIL: 'ops@example.com',
    };
    expect(() => loadConfig(env)).toThrow();
    const valid = loadConfig({ ...env, ADMIN_PASSWORD: randomBytes(12).toString('hex') });
    expect(valid.WEBHOOK_REPLAY_STATUS).toBe(409);
  });
});

describe('order state machine', () => {
  const statuses: OrderStatus[] = [
    'PLACED',
    'ACCEPTED',
    'READY',
    'PICKED_UP',
    'DELIVERED',
    'CANCELLED',
  ];

  it('allows only documented transitions and treats DELIVERED/CANCELLED as final', () => {
    const legal = new Set([
      'PLACED->ACCEPTED',
      'ACCEPTED->READY',
      'READY->PICKED_UP',
      'PICKED_UP->DELIVERED',
      'PLACED->CANCELLED',
      'ACCEPTED->CANCELLED',
      'READY->CANCELLED',
    ]);

    for (const from of statuses) {
      for (const to of statuses) {
        const rule = findTransitionRule(from, to);
        expect(rule !== null).toBe(legal.has(`${from}->${to}`));
      }
    }
  });

  it('checks ownership accurately per role', () => {
    const order = {
      customerId: 'cust-1',
      restaurantId: 'rest-1',
      riderId: 'rider-1',
    };
    const readyCancel = findTransitionRule('READY', 'CANCELLED')!;
    expect(actorMatchesOrder(readyCancel.allowedActors, 'cust-1', 'customer', order)).toBe(false);
    expect(actorMatchesOrder(readyCancel.allowedActors, 'rest-1', 'restaurant', order)).toBe(false);
    expect(actorMatchesOrder(readyCancel.allowedActors, 'admin-1', 'admin', order)).toBe(true);

    const pickup = findTransitionRule('READY', 'PICKED_UP')!;
    expect(actorMatchesOrder(pickup.allowedActors, 'rider-2', 'rider', order)).toBe(false);
    expect(actorMatchesOrder(pickup.allowedActors, 'rider-1', 'rider', order)).toBe(true);
  });
});

describe('payment webhook signature verification', () => {
  it('accepts valid raw-body HMAC signatures and rejects tampering or stale timestamps', () => {
    const secret = randomBytes(16).toString('hex');
    const raw = Buffer.from('{"id":"e1","type":"payment.succeeded","data":{"order_id":"x","amount":100}}');
    const nowSec = 1_700_000_000;
    const validSig = createHmac('sha256', secret).update(`${nowSec}.`).update(raw).digest('hex');

    expect(verifyWebhookSignature(raw, `t=${nowSec},v1=${validSig}`, secret, nowSec * 1000)).toBe(true);

    const reserialized = Buffer.from('{ "id": "e1", "type": "payment.succeeded", "data": { "order_id": "x", "amount": 100 } }');
    expect(verifyWebhookSignature(reserialized, `t=${nowSec},v1=${validSig}`, secret, nowSec * 1000)).toBe(false);

    expect(verifyWebhookSignature(raw, `t=${nowSec},v1=${validSig}`, secret, (nowSec + 301) * 1000)).toBe(false);
    expect(verifyWebhookSignature(raw, 'malformed', secret, nowSec * 1000)).toBe(false);
  });
});

describe('location store, routing, rankers, and ETA', () => {
  it('enforces the 60-second staleness rule while preserving last position for 2-minute checks', async () => {
    const store = new InMemoryLocationStore(60);
    const now = new Date();
    const stale = new Date(now.getTime() - 65_000);

    await store.ping('r-online', { lat: 23.67, lng: 86.15 }, now);
    await store.ping('r-stale', { lat: 23.6701, lng: 86.1501 }, stale);

    const nearby = await store.nearby({ lat: 23.67, lng: 86.15 }, 3, 10, now);
    expect(nearby.map((entry) => entry.riderId)).toEqual(['r-online']);

    const removed = await store.removeStale(new Date(now.getTime() - 60_000));
    expect(removed).toEqual(['r-stale']);
    expect(await store.getPosition('r-stale')).toMatchObject({ atMs: stale.getTime() });
  });

  it('picks the shortest valid stop sequence among all 6 permutations for 2 orders', () => {
    const route = computeBestRoute(
      { lat: 23.67, lng: 86.15 },
      [
        {
          orderId: 'o1',
          pickedUp: false,
          restaurant: { lat: 23.6705, lng: 86.1505 },
          drop: { lat: 23.68, lng: 86.16 },
        },
        {
          orderId: 'o2',
          pickedUp: false,
          restaurant: { lat: 23.6706, lng: 86.1506 },
          drop: { lat: 23.681, lng: 86.161 },
        },
      ],
      travelConfig,
    );

    expect(route.stops).toHaveLength(4);
    expect(route.stops.slice(0, 2).every((stop) => stop.type === 'pickup')).toBe(true);
    expect(route.stops.slice(2).every((stop) => stop.type === 'drop')).toBe(true);
  });

  it('ranks nearest eligible riders and batches close un-picked-up orders', () => {
    const order = {
      id: 'order-2',
      restaurant: { lat: 23.671, lng: 86.151 },
      drop: { lat: 23.681, lng: 86.161 },
    };

    const candidates: DispatchCandidate[] = [
      {
        riderId: 'far-free',
        point: { lat: 23.675, lng: 86.155 },
        distanceKm: haversineKm({ lat: 23.675, lng: 86.155 }, order.restaurant),
        capacity: 2,
        activeCount: 0,
        reservedCount: 0,
        existingTasks: [],
      },
      {
        riderId: 'full',
        point: order.restaurant,
        distanceKm: 0,
        capacity: 2,
        activeCount: 2,
        reservedCount: 0,
        existingTasks: [],
      },
      {
        riderId: 'batchable',
        point: { lat: 23.6705, lng: 86.1505 },
        distanceKm: haversineKm({ lat: 23.6705, lng: 86.1505 }, order.restaurant),
        capacity: 2,
        activeCount: 1,
        reservedCount: 0,
        existingTasks: [
          {
            orderId: 'order-1',
            status: 'READY',
            restaurant: { lat: 23.6711, lng: 86.1511 },
            drop: { lat: 23.6815, lng: 86.1615 },
          },
        ],
      },
    ];

    const nearest = new NearestRanker().rank(order, candidates);
    expect(nearest.map((r) => r.riderId)).toEqual(['batchable', 'far-free']);

    const batched = new BatchingRanker(travelConfig).rank(order, candidates);
    expect(batched[0]?.riderId).toBe('batchable');
    expect(batched.some((r) => r.riderId === 'full')).toBe(false);
    expect(zoneIdForPoint(order.restaurant)).toBe(zoneIdForPoint(candidates[2]!.point));
  });

  it('computes sensible ETA across order lifecycle stages', async () => {
    const store = new InMemoryLocationStore(60);
    const now = new Date();
    await store.ping('rider-1', { lat: 23.675, lng: 86.15 }, now);
    const etaService = new EtaService(store, {
      ...travelConfig,
      prepTimeMinutes: 15,
      pickupAllowanceSeconds: 300,
    });

    const base = {
      id: 'o1',
      restaurant: { lat: 23.67, lng: 86.15 },
      drop: { lat: 23.69, lng: 86.15 },
      acceptedAt: new Date(now.getTime() - 10 * 60_000),
    };

    const placedEta = await etaService.estimate({ ...base, status: 'PLACED', riderId: null }, undefined, now);
    const acceptedEta = await etaService.estimate({ ...base, status: 'ACCEPTED', riderId: null }, undefined, now);
    const readyEta = await etaService.estimate({ ...base, status: 'READY', riderId: null }, undefined, now);
    const pickedEta = await etaService.estimate({ ...base, status: 'PICKED_UP', riderId: 'rider-1' }, undefined, now);
    const deliveredEta = await etaService.estimate({ ...base, status: 'DELIVERED', riderId: 'rider-1' }, undefined, now);

    expect(placedEta).toBeGreaterThan(acceptedEta);
    expect(acceptedEta).toBeGreaterThan(readyEta);
    expect(readyEta).toBeGreaterThan(pickedEta);
    expect(deliveredEta).toBe(0);
  });
});

describe('delay classifier and LLM grounding guard', () => {
  it('classifies all delay reasons and prioritizes RIDER_OFFLINE', () => {
    const now = Date.now();
    expect(classifyDelay(makeDelayFacts({ paymentStatus: 'PENDING', createdAtMs: now - 130_000, nowMs: now })).reason).toBe('PAYMENT_PENDING');
    expect(classifyDelay(makeDelayFacts({ paidAtMs: now - 200_000, nowMs: now })).reason).toBe('RESTAURANT_NOT_ACCEPTED');
    expect(classifyDelay(makeDelayFacts({ status: 'ACCEPTED', acceptedAtMs: now - 21 * 60_000, nowMs: now })).reason).toBe('SLOW_PREPARATION');
    expect(classifyDelay(makeDelayFacts({ status: 'READY', readyAtMs: now - 70_000, nowMs: now })).reason).toBe('NO_RIDER_AVAILABLE');
    expect(classifyDelay(makeDelayFacts({ status: 'READY', readyAtMs: now - 10_000, expiredOffersCount: 2, nowMs: now })).reason).toBe('OFFERS_UNANSWERED');
    expect(classifyDelay(makeDelayFacts({ status: 'READY', riderId: 'r1', riderLastSeenMs: now - 5000, offerAcceptedAtMs: now - 11 * 60_000, nowMs: now })).reason).toBe('SLOW_PICKUP');
    expect(classifyDelay(makeDelayFacts({ status: 'PICKED_UP', riderId: 'r1', riderLastSeenMs: now - 5000, pickedUpAtMs: now - 900_000, pickupEtaSeconds: 300, nowMs: now })).reason).toBe('SLOW_DELIVERY');
    expect(classifyDelay(makeDelayFacts({ status: 'READY', riderId: 'r1', riderLastSeenMs: now - 90_000, offerAcceptedAtMs: now - 11 * 60_000, nowMs: now })).reason).toBe('RIDER_OFFLINE');
    expect(classifyDelay(makeDelayFacts({ status: 'READY', readyAtMs: now - 10_000, nowMs: now })).reason).toBe('ON_TIME');
  });

  it('rejects LLM replies mentioning a contradicting order status', () => {
    expect(hasContradictingStatus('Your order is DELIVERED.', 'READY')).toBe(true);
    expect(hasContradictingStatus('Your order was picked up 2 minutes ago.', 'ACCEPTED')).toBe(true);
    expect(hasContradictingStatus('Your order is READY and waiting for a rider.', 'READY')).toBe(false);
  });
});
