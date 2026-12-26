import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker, type Job } from 'bullmq';
import { DispatchRepository } from './modules/dispatch/dispatch.repository.js';
import { DispatchService } from './modules/dispatch/dispatch.service.js';
import { BatchingRanker, NearestRanker } from './modules/dispatch/rankers.js';
import { SurgeService } from './modules/dispatch/surge.service.js';
import { OrdersRepository } from './modules/orders/orders.repository.js';
import { RedisLocationStore } from './modules/riders/redisLocationStore.js';
import { RedisTrackingPublisher } from './modules/tracking/tracking.hub.js';
import { loadConfig } from './shared/config.js';
import { closePool, createPool } from './shared/db.js';
import { runMigrations } from './shared/migrate.js';
import {
  BullDispatchQueue,
  DISPATCH_QUEUE_NAME,
  JOB_DISPATCH_ORDER,
  JOB_DISPATCH_WAITING,
  JOB_EXPIRE_OFFER,
  type DispatchOrderJob,
  type ExpireOfferJob,
} from './shared/queue.js';
import { closeRedis, createBlockingRedis, createRedis } from './shared/redis.js';

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');
const RECONCILE_INTERVAL_MS = 5000;
const SWEEP_INTERVAL_MS = 5000;

function log(level: string, msg: string, extra: Record<string, unknown> = {}): void {
  const stream = level === 'error' || level === 'fatal' ? process.stderr : process.stdout;
  stream.write(`${JSON.stringify({ level, msg, ...extra })}\n`);
}

async function main(): Promise<void> {
  const config = loadConfig();
  const pool = createPool(config, (error) => log('error', error.message, { source: 'postgres' }), 'tomato-live-worker');
  const redis = createRedis(config, (error) => log('error', error.message, { source: 'redis' }));
  const queueRedis = createBlockingRedis(config, (error) => log('error', error.message, { source: 'redis-queue' }));
  const workerRedis = createBlockingRedis(config, (error) => log('error', error.message, { source: 'redis-worker' }));
  const dispatchQueue = new BullDispatchQueue(queueRedis);

  let workerRef: Worker | undefined;
  let reconcileTimer: NodeJS.Timeout | undefined;
  let sweepTimer: NodeJS.Timeout | undefined;
  let shuttingDown = false;

  const shutdown = async (signal: string, exitCode: number): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    log('info', 'Shutting down worker', { signal });
    if (reconcileTimer) {
      clearInterval(reconcileTimer);
    }
    if (sweepTimer) {
      clearInterval(sweepTimer);
    }
    try {
      if (workerRef) {
        await workerRef.close();
      }
    } finally {
      await Promise.allSettled([
        dispatchQueue.close(),
        closeRedis(workerRedis),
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

    const travelConfig = {
      roadFactor: config.ROAD_FACTOR,
      speedKmh: config.AVG_SPEED_KMH,
      stopServiceSeconds: config.STOP_SERVICE_SECONDS,
    };
    const locationStore = new RedisLocationStore(redis, config.OFFLINE_THRESHOLD_SECONDS);
    const ordersRepo = new OrdersRepository(pool);
    const dispatchRepo = new DispatchRepository(pool);
    const trackingPublisher = new RedisTrackingPublisher(redis);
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

    const worker = new Worker(
      DISPATCH_QUEUE_NAME,
      async (job: Job) => {
        if (job.name === JOB_DISPATCH_ORDER) {
          const data = job.data as DispatchOrderJob;
          await dispatchService.dispatch(data.orderId);
          return;
        }
        if (job.name === JOB_EXPIRE_OFFER) {
          const data = job.data as ExpireOfferJob;
          const released = await dispatchService.releaseOffer(data.offerId, 'EXPIRED');
          if (released.released && released.orderStillWaiting && released.orderId) {
            await dispatchService.dispatch(released.orderId);
          }
          return;
        }
        if (job.name === JOB_DISPATCH_WAITING) {
          await dispatchService.dispatchWaiting();
        }
      },
      {
        connection: workerRedis,
        concurrency: config.WORKER_CONCURRENCY,
      },
    );

    worker.on('failed', (job, error) => {
      log('error', error.message, {
        source: 'worker',
        job_id: job?.id,
        job_name: job?.name,
      });
    });
    worker.on('error', (error) => {
      log('error', error.message, { source: 'worker' });
    });
    workerRef = worker;

    let reconciling = false;
    reconcileTimer = setInterval(() => {
      if (reconciling || shuttingDown) {
        return;
      }
      reconciling = true;
      void dispatchService
        .reconcile()
        .catch((error: unknown) => {
          log('error', error instanceof Error ? error.message : String(error), {
            source: 'reconciler',
          });
        })
        .finally(() => {
          reconciling = false;
        });
    }, RECONCILE_INTERVAL_MS);

    let sweeping = false;
    sweepTimer = setInterval(() => {
      if (sweeping || shuttingDown) {
        return;
      }
      sweeping = true;
      void dispatchService
        .sweepOffline()
        .catch((error: unknown) => {
          log('error', error instanceof Error ? error.message : String(error), {
            source: 'sweeper',
          });
        })
        .finally(() => {
          sweeping = false;
        });
    }, SWEEP_INTERVAL_MS);

    log('info', 'Dispatch worker started');
  } catch (error) {
    await Promise.allSettled([
      dispatchQueue.close(),
      closeRedis(workerRedis),
      closeRedis(queueRedis),
      closeRedis(redis),
      closePool(pool),
    ]);
    throw error;
  }
}

main().catch((error: unknown) => {
  log('fatal', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
