import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { AdminService } from '../../src/modules/admin/admin.service.js';
import { AuthService } from '../../src/modules/auth/auth.service.js';
import { DispatchRepository } from '../../src/modules/dispatch/dispatch.repository.js';
import { DispatchService } from '../../src/modules/dispatch/dispatch.service.js';
import { OfferService } from '../../src/modules/dispatch/offers.service.js';
import { BatchingRanker, NearestRanker } from '../../src/modules/dispatch/rankers.js';
import { SurgeService } from '../../src/modules/dispatch/surge.service.js';
import { EvalService } from '../../src/modules/eval/eval.service.js';
import { OrdersRepository } from '../../src/modules/orders/orders.repository.js';
import { OrdersService } from '../../src/modules/orders/orders.service.js';
import { PaymentService } from '../../src/modules/payments/payments.service.js';
import { RedisLocationStore } from '../../src/modules/riders/redisLocationStore.js';
import { RidersService } from '../../src/modules/riders/riders.service.js';
import { SupportService } from '../../src/modules/support/support.service.js';
import { EtaService } from '../../src/modules/tracking/eta.service.js';
import { RedisTrackingPublisher, TrackingHub } from '../../src/modules/tracking/tracking.hub.js';
import { createAuthGuards } from '../../src/shared/auth.js';
import { loadConfig, type AppConfig } from '../../src/shared/config.js';
import { closePool, createPool, pingDatabase } from '../../src/shared/db.js';
import { runMigrations } from '../../src/shared/migrate.js';
import { BullDispatchQueue } from '../../src/shared/queue.js';
import { RedisRateLimiter } from '../../src/shared/rateLimit.js';
import { closeRedis, createBlockingRedis, createRedis, pingRedis } from '../../src/shared/redis.js';

const hasInfra = Boolean(process.env['DATABASE_URL'] && process.env['REDIS_URL']);
const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'migrations');

describe.skipIf(!hasInfra)('G1 integration and race tests', () => {
  let config: AppConfig;
  let pool: Pool;
  let redis: Redis;
  let subRedis: Redis;
  let queueRedis: Redis;
  let queue: BullDispatchQueue;
  let trackingHub: TrackingHub;
  let locationStore: RedisLocationStore;
  let dispatchService: DispatchService;
  let app: FastifyInstance;

  function signWebhook(raw: string, tsOffsetSeconds = 0): string {
    const t = Math.floor(Date.now() / 1000) + tsOffsetSeconds;
    const sig = createHmac('sha256', config.WEBHOOK_SECRET).update(`${t}.${raw}`).digest('hex');
    return `t=${t},v1=${sig}`;
  }

  async function seedAndReadyOrder(
    customerToken: string,
    restaurantId: string,
    restaurantToken: string,
  ): Promise<{ id: string; total: number }> {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${customerToken}`,
        'idempotency-key': randomUUID(),
      },
      payload: { restaurant_id: restaurantId, items: [{ name: 'Dish', qty: 1, price: 300 }] },
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json<{ id: string; total: number }>();

    const webhookBody = JSON.stringify({
      id: `evt_${randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: created.id, amount: created.total },
    });
    const payRes = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': signWebhook(webhookBody),
      },
      payload: webhookBody,
    });
    expect(payRes.statusCode).toBe(200);

    const acceptRes = await app.inject({
      method: 'POST',
      url: `/api/orders/${created.id}/status`,
      headers: { authorization: `Bearer ${restaurantToken}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(acceptRes.statusCode).toBe(200);

    const readyRes = await app.inject({
      method: 'POST',
      url: `/api/orders/${created.id}/status`,
      headers: { authorization: `Bearer ${restaurantToken}` },
      payload: { status: 'READY' },
    });
    expect(readyRes.statusCode).toBe(200);

    return created;
  }

  async function assertInvariants(): Promise<void> {
    const doubleOffers = await pool.query(
      `SELECT order_id FROM offers
       WHERE status IN ('PENDING', 'ACCEPTED')
       GROUP BY order_id HAVING count(*) > 1`,
    );
    const overCapacity = await pool.query(
      `SELECT r.user_id FROM riders r
       JOIN orders o ON o.rider_id = r.user_id
       WHERE o.status IN ('READY', 'PICKED_UP')
       GROUP BY r.user_id, r.capacity HAVING count(*) > r.capacity`,
    );
    expect(doubleOffers.rows).toHaveLength(0);
    expect(overCapacity.rows).toHaveLength(0);
  }

  beforeAll(async () => {
    config = loadConfig({
      ...process.env,
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      ENABLE_EVAL_HOOKS: 'true',
      JWT_SECRET: process.env['JWT_SECRET'] ?? randomBytes(24).toString('hex'),
      WEBHOOK_SECRET: process.env['WEBHOOK_SECRET'] ?? randomBytes(16).toString('hex'),
      RATE_LIMIT_ORDERS_PER_MIN: '1000',
      RATE_LIMIT_LOCATION_PER_MIN: '1000',
    });

    const noopError = () => undefined;
    pool = createPool(config, noopError, 'tomato-live-test');
    redis = createRedis(config, noopError);
    subRedis = createBlockingRedis(config, noopError);
    queueRedis = createBlockingRedis(config, noopError);
    queue = new BullDispatchQueue(queueRedis);
    trackingHub = new TrackingHub(subRedis);

    await runMigrations(pool, migrationsDir);

    const authService = new AuthService(pool, config.JWT_SECRET);
    const authGuards = createAuthGuards(config.JWT_SECRET);
    const rateLimiter = new RedisRateLimiter(redis);
    const travelConfig = {
      roadFactor: config.ROAD_FACTOR,
      speedKmh: config.AVG_SPEED_KMH,
      stopServiceSeconds: config.STOP_SERVICE_SECONDS,
    };
    locationStore = new RedisLocationStore(redis, config.OFFLINE_THRESHOLD_SECONDS);
    const ordersRepo = new OrdersRepository(pool);
    const dispatchRepo = new DispatchRepository(pool);
    const trackingPublisher = new RedisTrackingPublisher(redis);
    const etaService = new EtaService(locationStore, {
      ...travelConfig,
      prepTimeMinutes: config.PREP_TIME_MINUTES,
      pickupAllowanceSeconds: config.PICKUP_ALLOWANCE_SECONDS,
    });
    const surgeService = new SurgeService(pool, locationStore, false);
    dispatchService = new DispatchService(
      pool,
      dispatchRepo,
      ordersRepo,
      locationStore,
      new NearestRanker(),
      new BatchingRanker(travelConfig),
      surgeService,
      queue,
      trackingPublisher,
      config.OFFER_TTL_SECONDS,
      config.OFFLINE_THRESHOLD_SECONDS,
      config.REVOKE_OFFLINE_SECONDS,
    );

    app = await buildApp({
      config,
      checkPostgres: () => pingDatabase(pool, config.HEALTH_CHECK_TIMEOUT_MS),
      checkRedis: () => pingRedis(redis, config.HEALTH_CHECK_TIMEOUT_MS),
      modules: {
        auth: {
          authService,
          rateLimiter,
          loginRateLimitPerMin: config.RATE_LIMIT_LOGIN_PER_MIN,
        },
        orders: {
          ordersService: new OrdersService(
            pool,
            ordersRepo,
            queue,
            locationStore,
            etaService,
            trackingPublisher,
          ),
          authGuards,
          rateLimiter,
          ordersRateLimitPerMin: config.RATE_LIMIT_ORDERS_PER_MIN,
        },
        payments: {
          paymentService: new PaymentService(
            pool,
            ordersRepo,
            trackingPublisher,
            config.WEBHOOK_SECRET,
            config.WEBHOOK_REPLAY_STATUS,
          ),
        },
        riders: {
          ridersService: new RidersService(
            locationStore,
            ordersRepo,
            etaService,
            trackingPublisher,
            travelConfig,
          ),
          authGuards,
          rateLimiter,
          locationRateLimitPerMin: config.RATE_LIMIT_LOCATION_PER_MIN,
        },
        offers: {
          offerService: new OfferService(
            pool,
            ordersRepo,
            dispatchService,
            queue,
            locationStore,
            etaService,
            trackingPublisher,
          ),
          authGuards,
        },
        tracking: {
          authGuards,
          ordersRepo,
          locationStore,
          etaService,
          trackingHub,
          corsOrigins: config.CORS_ORIGIN,
        },
        support: {
          supportService: new SupportService(
            pool,
            ordersRepo,
            locationStore,
            etaService,
            null,
            config.OFFLINE_THRESHOLD_SECONDS,
          ),
          authGuards,
          rateLimiter,
          supportRateLimitPerMin: config.RATE_LIMIT_SUPPORT_PER_MIN,
        },
        admin: {
          adminService: new AdminService(
            pool,
            locationStore,
            surgeService,
            config.OFFLINE_THRESHOLD_SECONDS,
          ),
          authGuards,
        },
        eval: {
          evalService: new EvalService(pool, config.JWT_SECRET),
        },
      },
    });
  });

  beforeEach(async () => {
    await pool.query(
      'TRUNCATE order_events, payment_events, offers, orders, riders, users RESTART IDENTITY CASCADE',
    );
    await redis.flushdb();
  });

  afterAll(async () => {
    await app?.close();
    trackingHub?.close();
    await Promise.allSettled([
      queue?.close(),
      subRedis ? closeRedis(subRedis) : Promise.resolve(),
      queueRedis ? closeRedis(queueRedis) : Promise.resolve(),
      redis ? closeRedis(redis) : Promise.resolve(),
      pool ? closePool(pool) : Promise.resolve(),
    ]);
  });

  async function seedActors(riders = 1, restaurants = 1, customers = 1, capacity = 2) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: {
        riders,
        restaurants,
        customers,
        near: { lat: 23.67, lng: 86.15 },
        rider_capacity: capacity,
      },
    });
    expect(res.statusCode).toBe(200);
    return res.json<{
      riders: Array<{ id: string; token: string; capacity: number }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    }>();
  }

  it('accepts the same offer 20 times in parallel with one assignment', async () => {
    const actors = await seedActors(1, 1, 1, 2);
    const rider = actors.riders[0]!;
    const rest = actors.restaurants[0]!;
    const cust = actors.customers[0]!;
    await locationStore.ping(rider.id, { lat: 23.67, lng: 86.15 }, new Date());
    const order = await seedAndReadyOrder(cust.token, rest.id, rest.token);
    const offer = await dispatchService.dispatch(order.id);
    expect(offer.offered).toBe(true);

    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        app.inject({
          method: 'POST',
          url: `/api/riders/${rider.id}/offers/${offer.offerId}/accept`,
          headers: { authorization: `Bearer ${rider.token}` },
        }),
      ),
    );
    expect(results.every((r) => r.statusCode === 200)).toBe(true);
    const riderRow = await pool.query<{ active_count: number; reserved_count: number }>(
      'SELECT active_count, reserved_count FROM riders WHERE user_id = $1',
      [rider.id],
    );
    expect(riderRow.rows[0]).toEqual({ active_count: 1, reserved_count: 0 });
    await assertInvariants();
  });

  it('resolves accept racing expiry to either ACCEPTED or EXPIRED, never both', async () => {
    const actors = await seedActors(1, 1, 1, 2);
    const rider = actors.riders[0]!;
    const rest = actors.restaurants[0]!;
    const cust = actors.customers[0]!;
    await locationStore.ping(rider.id, { lat: 23.67, lng: 86.15 }, new Date());
    const order = await seedAndReadyOrder(cust.token, rest.id, rest.token);
    const offer = await dispatchService.dispatch(order.id);
    await pool.query(`UPDATE offers SET expires_at = now() - interval '1 second' WHERE id = $1`, [offer.offerId]);

    const [acceptRes, expireRes] = await Promise.all([
      app.inject({
        method: 'POST',
        url: `/api/riders/${rider.id}/offers/${offer.offerId}/accept`,
        headers: { authorization: `Bearer ${rider.token}` },
      }),
      dispatchService.releaseOffer(offer.offerId!, 'EXPIRED'),
    ]);

    expect([200, 409]).toContain(acceptRes.statusCode);
    const offerRow = await pool.query<{ status: string }>('SELECT status FROM offers WHERE id = $1', [offer.offerId]);
    expect(['ACCEPTED', 'EXPIRED']).toContain(offerRow.rows[0]?.status);
    if (offerRow.rows[0]?.status === 'EXPIRED') {
      expect(expireRes.released || acceptRes.statusCode === 409).toBe(true);
    }
    await assertInvariants();
  });

  it('caps a rider with capacity 2 to at most 2 offers across 5 waiting orders', async () => {
    const actors = await seedActors(1, 1, 1, 2);
    const rider = actors.riders[0]!;
    const rest = actors.restaurants[0]!;
    const cust = actors.customers[0]!;
    await locationStore.ping(rider.id, { lat: 23.67, lng: 86.15 }, new Date());

    const orders = await Promise.all(
      Array.from({ length: 5 }, () => seedAndReadyOrder(cust.token, rest.id, rest.token)),
    );
    await Promise.all(orders.map((order) => dispatchService.dispatch(order.id, false)));

    const riderOffers = await pool.query(
      `SELECT id FROM offers WHERE rider_id = $1 AND status IN ('PENDING', 'ACCEPTED')`,
      [rider.id],
    );
    expect(riderOffers.rows.length).toBeLessThanOrEqual(2);
    await assertInvariants();
  });

  it('creates one offer across duplicate parallel dispatch calls', async () => {
    const actors = await seedActors(3, 1, 1, 2);
    for (const rider of actors.riders) {
      await locationStore.ping(rider.id, { lat: 23.67, lng: 86.15 }, new Date());
    }
    const order = await seedAndReadyOrder(
      actors.customers[0]!.token,
      actors.restaurants[0]!.id,
      actors.restaurants[0]!.token,
    );
    await Promise.all(Array.from({ length: 10 }, () => dispatchService.dispatch(order.id, false)));
    const offers = await pool.query(
      `SELECT id FROM offers WHERE order_id = $1 AND status IN ('PENDING', 'ACCEPTED')`,
      [order.id],
    );
    expect(offers.rows).toHaveLength(1);
    await assertInvariants();
  });

  it('creates one order when the same idempotency key is sent 20 times in parallel', async () => {
    const actors = await seedActors(1, 1, 1, 2);
    const key = randomUUID();
    const body = { restaurant_id: actors.restaurants[0]!.id, items: [{ name: 'Tea', qty: 1, price: 50 }] };

    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        app.inject({
          method: 'POST',
          url: '/api/orders',
          headers: {
            authorization: `Bearer ${actors.customers[0]!.token}`,
            'idempotency-key': key,
          },
          payload: body,
        }),
      ),
    );
    expect(responses.every((r) => r.statusCode === 200 || r.statusCode === 201)).toBe(true);
    const ids = new Set(responses.map((r) => r.json<{ id: string }>().id));
    expect(ids.size).toBe(1);

    const reused = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${actors.customers[0]!.token}`,
        'idempotency-key': key,
      },
      payload: { restaurant_id: actors.restaurants[0]!.id, items: [{ name: 'Other', qty: 2, price: 99 }] },
    });
    expect(reused.statusCode).toBe(422);
  });

  it('rejects forged, stale, unknown-order, wrong-amount, and replayed webhooks', async () => {
    const actors = await seedActors(1, 1, 1, 2);
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${actors.customers[0]!.token}`,
        'idempotency-key': randomUUID(),
      },
      payload: { restaurant_id: actors.restaurants[0]!.id },
    });
    const order = createRes.json<{ id: string; total: number }>();

    const unknownBody = JSON.stringify({
      id: `evt_${randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: randomUUID(), amount: 100 },
    });
    const unknownRes = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': signWebhook(unknownBody) },
      payload: unknownBody,
    });
    expect(unknownRes.statusCode).toBe(404);

    const raw = JSON.stringify({
      id: `evt_${randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    });
    const forged = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}` },
      payload: raw,
    });
    expect(forged.statusCode).toBe(401);

    const stale = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': signWebhook(raw, -400) },
      payload: raw,
    });
    expect(stale.statusCode).toBe(401);

    const wrongAmountRaw = JSON.stringify({
      id: `evt_${randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total + 1 },
    });
    const wrongAmount = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': signWebhook(wrongAmountRaw) },
      payload: wrongAmountRaw,
    });
    expect(wrongAmount.statusCode).toBe(422);

    const first = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': signWebhook(raw) },
      payload: raw,
    });
    expect(first.statusCode).toBe(200);

    const replay = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': signWebhook(raw) },
      payload: raw,
    });
    expect(replay.statusCode).toBe(409);
  });

  it('refuses admin registration, rejects illegal transitions, and handles offline revocation and support grounding', async () => {
    const adminReg = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        email: 'evil@example.com',
        password: randomBytes(12).toString('hex'),
        role: 'admin',
      },
    });
    expect(adminReg.statusCode).toBe(400);

    const actors = await seedActors(2, 1, 2, 2);
    const [r1, r2] = actors.riders as [
      { id: string; token: string; capacity: number },
      { id: string; token: string; capacity: number },
    ];
    const [c1, c2] = actors.customers as [
      { id: string; token: string },
      { id: string; token: string },
    ];
    const rest = actors.restaurants[0]!;

    await locationStore.ping(r1.id, { lat: 23.67, lng: 86.15 }, new Date());
    const order = await seedAndReadyOrder(c1.token, rest.id, rest.token);

    const illegal = await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'DELIVERED' },
    });
    expect(illegal.statusCode).toBe(409);

    const supportOwn = await app.inject({
      method: 'POST',
      url: '/api/support/ask',
      headers: { authorization: `Bearer ${c1.token}` },
      payload: { question: 'Where is my order?', order_id: order.id },
    });
    expect(supportOwn.statusCode).toBe(200);
    expect(supportOwn.json<{ status: string; source: string }>()).toMatchObject({
      status: 'READY',
      source: 'rules',
    });

    const supportOther = await app.inject({
      method: 'POST',
      url: '/api/support/ask',
      headers: { authorization: `Bearer ${c2.token}` },
      payload: { question: 'Where is it?', order_id: order.id },
    });
    expect(supportOther.statusCode).toBe(404);

    const firstOffer = await dispatchService.dispatch(order.id);
    expect(firstOffer.riderId).toBe(r1.id);
    const accept = await app.inject({
      method: 'POST',
      url: `/api/riders/${r1.id}/offers/${firstOffer.offerId}/accept`,
      headers: { authorization: `Bearer ${r1.token}` },
    });
    expect(accept.statusCode).toBe(200);

    await locationStore.ping(r1.id, { lat: 23.67, lng: 86.15 }, new Date(Date.now() - 130_000));
    await locationStore.ping(r2.id, { lat: 23.6705, lng: 86.1505 }, new Date());

    const sweep = await dispatchService.sweepOffline();
    expect(sweep.revokedAssignments).toBe(1);

    const secondOffer = await dispatchService.dispatch(order.id);
    expect(secondOffer.riderId).toBe(r2.id);
    await assertInvariants();
  });

  it('never offers an order to a rider silent for over 60 seconds', async () => {
    const actors = await seedActors(2, 1, 1, 2);
    const [silentRider, activeRider] = actors.riders as [
      { id: string; token: string; capacity: number },
      { id: string; token: string; capacity: number },
    ];
    const rest = actors.restaurants[0]!;
    const cust = actors.customers[0]!;

    await locationStore.ping(silentRider.id, { lat: 23.67, lng: 86.15 }, new Date(Date.now() - 65_000));
    const order = await seedAndReadyOrder(cust.token, rest.id, rest.token);

    const noOffer = await dispatchService.dispatch(order.id, false);
    expect(noOffer.offered).toBe(false);

    await locationStore.ping(activeRider.id, { lat: 23.672, lng: 86.152 }, new Date());
    const offer = await dispatchService.dispatch(order.id, false);
    expect(offer.offered).toBe(true);
    expect(offer.riderId).toBe(activeRider.id);
    await assertInvariants();
  });
});
