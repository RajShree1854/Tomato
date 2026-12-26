import type { Redis } from 'ioredis';

export type TrackingEventName = 'snapshot' | 'status' | 'rider_location' | 'eta' | 'heartbeat';

export interface TrackingMessage {
  event: TrackingEventName;
  data: Record<string, unknown>;
}

export interface TrackingPublisher {
  publish(orderId: string, message: TrackingMessage): Promise<void>;
}

export class RedisTrackingPublisher implements TrackingPublisher {
  constructor(private readonly redis: Redis) {}

  async publish(orderId: string, message: TrackingMessage): Promise<void> {
    await this.redis.publish(orderChannel(orderId), JSON.stringify(message));
  }
}

export function orderChannel(orderId: string): string {
  return `order:${orderId}`;
}

export type TrackingListener = (message: TrackingMessage) => void;

export class TrackingHub {
  private readonly listeners = new Map<string, Set<TrackingListener>>();
  private readonly pendingUnsubscribes = new Map<string, Promise<unknown>>();
  private readonly boundOnMessage: (channel: string, payload: string) => void;

  constructor(private readonly subscriber: Redis) {
    this.boundOnMessage = (channel: string, payload: string) => {
      const set = this.listeners.get(channel);
      if (!set || set.size === 0) {
        return;
      }
      let parsed: TrackingMessage;
      try {
        parsed = JSON.parse(payload) as TrackingMessage;
      } catch {
        return;
      }
      for (const listener of set) {
        listener(parsed);
      }
    };
    this.subscriber.on('message', this.boundOnMessage);
  }

  async subscribe(orderId: string, listener: TrackingListener): Promise<() => Promise<void>> {
    const channel = orderChannel(orderId);
    const pendingUnsub = this.pendingUnsubscribes.get(channel);
    if (pendingUnsub) {
      await pendingUnsub;
    }

    let set = this.listeners.get(channel);
    const needsRedisSubscribe = !set || set.size === 0;
    if (!set) {
      set = new Set<TrackingListener>();
      this.listeners.set(channel, set);
    }
    set.add(listener);

    if (needsRedisSubscribe) {
      try {
        await this.subscriber.subscribe(channel);
      } catch (error) {
        set.delete(listener);
        if (set.size === 0) {
          this.listeners.delete(channel);
        }
        throw error;
      }
    }

    let unsubscribed = false;
    return async () => {
      if (unsubscribed) {
        return;
      }
      unsubscribed = true;
      const current = this.listeners.get(channel);
      if (!current) {
        return;
      }
      current.delete(listener);
      if (current.size === 0) {
        this.listeners.delete(channel);
        const promise = this.subscriber.unsubscribe(channel).catch(() => undefined);
        this.pendingUnsubscribes.set(channel, promise);
        await promise;
        if (this.pendingUnsubscribes.get(channel) === promise) {
          this.pendingUnsubscribes.delete(channel);
        }
      }
    };
  }

  close(): void {
    this.subscriber.off('message', this.boundOnMessage);
    this.listeners.clear();
  }
}
