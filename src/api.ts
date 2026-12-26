import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp } from './app.js';
import { AdminService } from './modules/admin/admin.service.js';
import { AuthService } from './modules/auth/auth.service.js';
import { DispatchRepository } from './modules/dispatch/dispatch.repository.js';
import { DispatchService } from './modules/dispatch/dispatch.service.js';
import { OfferService } from './modules/dispatch/offers.service.js';
import { BatchingRanker, NearestRanker } from './modules/dispatch/rankers.js';
import { SurgeService } from './modules/dispatch/surge.service.js';
import { EvalService } from './modules/eval/eval.service.js';
import { OrdersRepository } from './modules/orders/orders.repository.js';
import { OrdersService } from './modules/orders/orders.service.js';
import { PaymentService } from './modules/payments/payments.service.js';
import { RedisLocationStore } from './modules/riders/redisLocationStore.js';
import { RidersService } from './modules/riders/riders.service.js';
import { OpenAiLlmClient } from './modules/support/llmClient.js';
import { SupportService } from './modules/support/support.service.js';
import { EtaService } from './modules/tracking/eta.service.js';
import { RedisTrackingPublisher, TrackingHub } from './modules/tracking/tracking.hub.js';
import { createAuthGuards } from './shared/auth.js';
import { loadConfig } from './shared/config.js';
import { closePool, createPool, pingDatabase } from './shared/db.js';
import { runMigrations } from './shared/migrate.js';
import { BullDispatchQueue } from './shared/queue.js';
import { RedisRateLimiter } from './shared/rateLimit.js';
import { closeRedis, createBlockingRedis, createRedis, pingRedis } from './shared/redis.js';

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

async function main(): Promise<void> {
  const config = loadConfig();
  let appRef: Awaited<ReturnType<typeof buildApp>> | undefined;

  const logError = (source: string, error: Error): void => {
    if (appRef) {
      appRef.log.error({ err: error, source }, 'Infrastructure client error');
      return;
    }
    process.stderr.write(`${JSON.stringify({ level: 'error', source, msg: error.message })}\n`);
  };

  const pool = createPool(config, (error) => logError('postgres', error), 'tomato-live-api');
  const redis = createRedis(config, (error) => logError('redis', error));
  const subscriberRedis = createBlockingRedis(config, (error) => logError('redis-sub', error));
  const queueRedis = createBlockingRedis(config, (error) => logError('redis-queue', error));
  const dispatchQueue = new BullDispatchQueue(queueRedis);
  const trackingHub = new TrackingHub(subscriberRedis);

  let shuttingDown = false;
  const shutdown = async (signal: string, exitCode: number): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;

    try {
      if (appRef) {
        appRef.log.info({ signal }, 'Shutting down server');
        await appRef.close();
      }
    } finally {
      trackingHub.close();
      await Promise.allSettled([
        dispatchQueue.close(),
        closeRedis(subscriberRedis),
        closeRedis(queueRedis),
        closeRedis(redis),
        closePool(pool),
      ]);
      process.exitCode = exitCode;
    }
  };

  process.once('SIGINT', () => {
    void shutdown('SIGINT', 0);
  });
  process.once('SIGTERM', () => {
    void shutdown('SIGTERM', 0);
  });

  try {
    await runMigrations(pool, migrationsDir);

    const authService = new AuthService(pool, config.JWT_SECRET);
    if (config.ADMIN_EMAIL && config.ADMIN_PASSWORD) {
      await authService.seedAdmin(config.ADMIN_EMAIL, config.ADMIN_PASSWORD);
    }

    const authGuards = createAuthGuards(config.JWT_SECRET);
    const rateLimiter = new RedisRateLimiter(redis);
    const travelConfig = {
      roadFactor: config.ROAD_FACTOR,
      speedKmh: config.AVG_SPEED_KMH,
      stopServiceSeconds: config.STOP_SERVICE_SECONDS,
    };

    const locationStore = new RedisLocationStore(redis, config.OFFLINE_THRESHOLD_SECONDS);
    const ordersRepo = new OrdersRepository(pool);
    const dispatchRepo = new DispatchRepository(pool);
    const trackingPublisher = new RedisTrackingPublisher(redis);
    const etaService = new EtaService(locationStore, {
      ...travelConfig,
      prepTimeMinutes: config.PREP_TIME_MINUTES,
      pickupAllowanceSeconds: config.PICKUP_ALLOWANCE_SECONDS,
    });
    const surgeService = new SurgeService(pool, locationStore, config.BATCHING_ENABLED);
    const dispatchService = new DispatchService(
      pool,
      dispatchRepo,
      ordersRepo,
      locationStore,
      new NearestRanker(),
      new BatchingRanker(travelConfig),
      surgeService,
      dispatchQueue,
      trackingPublisher,
      config.OFFER_TTL_SECONDS,
      config.OFFLINE_THRESHOLD_SECONDS,
      config.REVOKE_OFFLINE_SECONDS,
    );
    const ordersService = new OrdersService(
      pool,
      ordersRepo,
      dispatchQueue,
      locationStore,
      etaService,
      trackingPublisher,
    );
    const paymentService = new PaymentService(
      pool,
      ordersRepo,
      trackingPublisher,
      config.WEBHOOK_SECRET,
      config.WEBHOOK_REPLAY_STATUS,
    );
    const ridersService = new RidersService(
      locationStore,
      ordersRepo,
      etaService,
      trackingPublisher,
      travelConfig,
    );
    const offerService = new OfferService(
      pool,
      ordersRepo,
      dispatchService,
      dispatchQueue,
      locationStore,
      etaService,
      trackingPublisher,
    );
    const llmClient = config.LLM_API_KEY
      ? new OpenAiLlmClient(
          config.LLM_API_KEY,
          config.LLM_BASE_URL,
          config.LLM_MODEL,
          config.LLM_TIMEOUT_MS,
        )
      : null;
    const supportService = new SupportService(
      pool,
      ordersRepo,
      locationStore,
      etaService,
      llmClient,
      config.OFFLINE_THRESHOLD_SECONDS,
    );
    const adminService = new AdminService(
      pool,
      locationStore,
      surgeService,
      config.OFFLINE_THRESHOLD_SECONDS,
    );
    const evalService = new EvalService(pool, config.JWT_SECRET);

    const app = await buildApp({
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
          ordersService,
          authGuards,
          rateLimiter,
          ordersRateLimitPerMin: config.RATE_LIMIT_ORDERS_PER_MIN,
        },
        payments: {
          paymentService,
        },
        riders: {
          ridersService,
          authGuards,
          rateLimiter,
          locationRateLimitPerMin: config.RATE_LIMIT_LOCATION_PER_MIN,
        },
        offers: {
          offerService,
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
          supportService,
          authGuards,
          rateLimiter,
          supportRateLimitPerMin: config.RATE_LIMIT_SUPPORT_PER_MIN,
        },
        admin: {
          adminService,
          authGuards,
        },
        eval: {
          evalService,
        },
      },
    });
    appRef = app;

    await app.listen({
      host: config.HOST,
      port: config.PORT,
    });
  } catch (error) {
    trackingHub.close();
    await Promise.allSettled([
      dispatchQueue.close(),
      closeRedis(subscriberRedis),
      closeRedis(queueRedis),
      closeRedis(redis),
      closePool(pool),
    ]);
    throw error;
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${JSON.stringify({ level: 'fatal', msg: message })}\n`);
  process.exitCode = 1;
});
