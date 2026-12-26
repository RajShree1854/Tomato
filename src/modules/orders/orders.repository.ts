import type { Pool, PoolClient } from 'pg';
import type { OrderStatus, PaymentStatus } from './stateMachine.js';

export interface OrderItem {
  name: string;
  qty: number;
  price: number;
}

export interface OrderRecord {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total: number;
  items: OrderItem[];
  drop_lat: number;
  drop_lng: number;
  idempotency_key: string;
  request_hash: string;
  ready_at: Date | null;
  created_at: Date;
}

export interface OrderWithRestaurant extends OrderRecord {
  restaurant_lat: number;
  restaurant_lng: number;
}

export interface OrderEventRecord {
  id: string;
  order_id: string;
  type: string;
  actor_id: string | null;
  data: Record<string, unknown> | null;
  at: Date;
}

export interface OrderReader {
  getForCustomer(orderId: string, customerId: string): Promise<OrderWithRestaurant | null>;
  getLatestForCustomer(customerId: string): Promise<OrderWithRestaurant | null>;
  getTimeline(orderId: string, customerId: string): Promise<OrderEventRecord[]>;
}

export class OrdersRepository implements OrderReader {
  constructor(private readonly pool: Pool) {}

  async getById(orderId: string): Promise<OrderRecord | null> {
    const result = await this.pool.query<OrderRecord>(
      `SELECT id, customer_id, restaurant_id, rider_id, status, payment_status,
              total, items, drop_lat, drop_lng, idempotency_key, request_hash,
              ready_at, created_at
       FROM orders
       WHERE id = $1`,
      [orderId],
    );
    return result.rows[0] ?? null;
  }

  async getWithRestaurant(orderId: string): Promise<OrderWithRestaurant | null> {
    const result = await this.pool.query<OrderWithRestaurant>(
      `SELECT o.id, o.customer_id, o.restaurant_id, o.rider_id, o.status, o.payment_status,
              o.total, o.items, o.drop_lat, o.drop_lng, o.idempotency_key, o.request_hash,
              o.ready_at, o.created_at,
              u.lat AS restaurant_lat, u.lng AS restaurant_lng
       FROM orders o
       JOIN users u ON u.id = o.restaurant_id
       WHERE o.id = $1`,
      [orderId],
    );
    return result.rows[0] ?? null;
  }

  async getForCustomer(orderId: string, customerId: string): Promise<OrderWithRestaurant | null> {
    const result = await this.pool.query<OrderWithRestaurant>(
      `SELECT o.id, o.customer_id, o.restaurant_id, o.rider_id, o.status, o.payment_status,
              o.total, o.items, o.drop_lat, o.drop_lng, o.idempotency_key, o.request_hash,
              o.ready_at, o.created_at,
              u.lat AS restaurant_lat, u.lng AS restaurant_lng
       FROM orders o
       JOIN users u ON u.id = o.restaurant_id
       WHERE o.id = $1 AND o.customer_id = $2`,
      [orderId, customerId],
    );
    return result.rows[0] ?? null;
  }

  async getLatestForCustomer(customerId: string): Promise<OrderWithRestaurant | null> {
    const result = await this.pool.query<OrderWithRestaurant>(
      `SELECT o.id, o.customer_id, o.restaurant_id, o.rider_id, o.status, o.payment_status,
              o.total, o.items, o.drop_lat, o.drop_lng, o.idempotency_key, o.request_hash,
              o.ready_at, o.created_at,
              u.lat AS restaurant_lat, u.lng AS restaurant_lng
       FROM orders o
       JOIN users u ON u.id = o.restaurant_id
       WHERE o.customer_id = $1
       ORDER BY (o.status NOT IN ('DELIVERED', 'CANCELLED')) DESC, o.created_at DESC
       LIMIT 1`,
      [customerId],
    );
    return result.rows[0] ?? null;
  }

  async getTimeline(orderId: string, customerId: string): Promise<OrderEventRecord[]> {
    const result = await this.pool.query<OrderEventRecord>(
      `SELECT e.id, e.order_id, e.type, e.actor_id, e.data, e.at
       FROM order_events e
       JOIN orders o ON o.id = e.order_id
       WHERE e.order_id = $1 AND o.customer_id = $2
       ORDER BY e.at ASC, e.id ASC`,
      [orderId, customerId],
    );
    return result.rows;
  }

  async getAcceptedAt(orderId: string): Promise<Date | null> {
    const result = await this.pool.query<{ at: Date }>(
      `SELECT at
       FROM order_events
       WHERE order_id = $1
         AND type = 'STATUS_CHANGED'
         AND data->>'to' = 'ACCEPTED'
       ORDER BY at DESC
       LIMIT 1`,
      [orderId],
    );
    return result.rows[0]?.at ?? null;
  }

  async getActiveOrdersForRider(riderId: string): Promise<OrderWithRestaurant[]> {
    const result = await this.pool.query<OrderWithRestaurant>(
      `SELECT o.id, o.customer_id, o.restaurant_id, o.rider_id, o.status, o.payment_status,
              o.total, o.items, o.drop_lat, o.drop_lng, o.idempotency_key, o.request_hash,
              o.ready_at, o.created_at,
              u.lat AS restaurant_lat, u.lng AS restaurant_lng
       FROM orders o
       JOIN users u ON u.id = o.restaurant_id
       WHERE o.rider_id = $1 AND o.status IN ('READY', 'PICKED_UP')
       ORDER BY o.created_at ASC`,
      [riderId],
    );
    return result.rows;
  }

  async recordEvent(
    client: PoolClient,
    orderId: string,
    type: string,
    actorId: string | null,
    data: Record<string, unknown>,
  ): Promise<void> {
    await client.query(
      `INSERT INTO order_events (order_id, type, actor_id, data)
       VALUES ($1, $2, $3, $4::jsonb)`,
      [orderId, type, actorId, JSON.stringify(data)],
    );
  }
}
