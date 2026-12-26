import { Queue } from 'bullmq';
import type { Redis } from 'ioredis';

export const DISPATCH_QUEUE_NAME = 'tomato-dispatch';

export const JOB_DISPATCH_ORDER = 'dispatch-order';
export const JOB_EXPIRE_OFFER = 'expire-offer';
export const JOB_DISPATCH_WAITING = 'dispatch-waiting';

export interface DispatchOrderJob {
  orderId: string;
}

export interface ExpireOfferJob {
  offerId: string;
  orderId: string;
}

export interface DispatchQueue {
  enqueueDispatchOrder(orderId: string, delayMs?: number): Promise<void>;
  enqueueExpireOffer(offerId: string, orderId: string, delayMs: number): Promise<void>;
  enqueueDispatchWaiting(): Promise<void>;
  close(): Promise<void>;
}

export class BullDispatchQueue implements DispatchQueue {
  private readonly queue: Queue;

  constructor(connection: Redis) {
    this.queue = new Queue(DISPATCH_QUEUE_NAME, {
      connection,
      defaultJobOptions: {
        attempts: 3,
        backoff: {
          type: 'exponential',
          delay: 1000,
        },
        removeOnComplete: 500,
        removeOnFail: 1000,
      },
    });
  }

  async enqueueDispatchOrder(orderId: string, delayMs = 0): Promise<void> {
    const jobId =
      delayMs > 0 ? `dispatch-${orderId}-${Math.floor(Date.now() / 1000)}` : `dispatch-${orderId}`;
    await this.queue.add(
      JOB_DISPATCH_ORDER,
      { orderId } satisfies DispatchOrderJob,
      {
        jobId,
        delay: delayMs,
        removeOnComplete: true,
      },
    );
  }

  async enqueueExpireOffer(offerId: string, orderId: string, delayMs: number): Promise<void> {
    await this.queue.add(
      JOB_EXPIRE_OFFER,
      { offerId, orderId } satisfies ExpireOfferJob,
      {
        jobId: `expire-${offerId}`,
        delay: delayMs,
        removeOnComplete: true,
      },
    );
  }

  async enqueueDispatchWaiting(): Promise<void> {
    const bucket = Math.floor(Date.now() / 500);
    await this.queue.add(
      JOB_DISPATCH_WAITING,
      {},
      {
        jobId: `dispatch-waiting-${bucket}`,
        removeOnComplete: true,
      },
    );
  }

  async close(): Promise<void> {
    await this.queue.close();
  }
}
