import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import { withTransaction } from '../../shared/db.js';
import { AppError } from '../../shared/errors.js';
import type { OrdersRepository } from '../orders/orders.repository.js';
import type { PaymentStatus } from '../orders/stateMachine.js';
import type { TrackingPublisher } from '../tracking/tracking.hub.js';

const SIGNATURE_PATTERN = /^t=(\d+),v1=([0-9a-f]{64})$/i;
const MAX_SIGNATURE_AGE_SECONDS = 300;

export const webhookPayloadSchema = z.object({
  id: z.string().trim().min(1).max(200),
  type: z.literal('payment.succeeded'),
  data: z.object({
    order_id: z.uuid(),
    amount: z.number().int().min(0),
  }),
});

export type WebhookPayload = z.infer<typeof webhookPayloadSchema>;

export interface WebhookResult {
  statusCode: 200;
  body: {
    received: true;
    order_id: string;
    payment_status: PaymentStatus;
    replayed: boolean;
  };
}

export function verifyWebhookSignature(
  rawBody: Buffer,
  header: string | undefined,
  secret: string,
  nowMs: number = Date.now(),
): boolean {
  if (!header) {
    return false;
  }
  const match = SIGNATURE_PATTERN.exec(header.trim());
  if (!match) {
    return false;
  }
  const timestamp = match[1];
  const signatureHex = match[2];
  if (!timestamp || !signatureHex) {
    return false;
  }
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > MAX_SIGNATURE_AGE_SECONDS) {
    return false;
  }
  const expected = createHmac('sha256', secret)
    .update(`${timestamp}.`)
    .update(rawBody)
    .digest();
  const provided = Buffer.from(signatureHex, 'hex');
  if (expected.length !== provided.length) {
    return false;
  }
  return timingSafeEqual(expected, provided);
}

export class PaymentService {
  constructor(
    private readonly pool: Pool,
    private readonly ordersRepo: OrdersRepository,
    private readonly trackingPublisher: TrackingPublisher,
    private readonly webhookSecret: string,
    private readonly replayStatus: 409 | 200,
  ) {}

  verify(rawBody: Buffer, header: string | undefined): boolean {
    return verifyWebhookSignature(rawBody, header, this.webhookSecret);
  }

  async handleEvent(rawBody: Buffer, signatureHeader: string | undefined): Promise<WebhookResult> {
    if (!this.verify(rawBody, signatureHeader)) {
      throw new AppError(401, 'INVALID_SIGNATURE', 'Invalid or expired webhook signature');
    }

    let decoded: unknown;
    try {
      decoded = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new AppError(400, 'BAD_REQUEST', 'Invalid JSON webhook payload');
    }

    const parsed = webhookPayloadSchema.safeParse(decoded);
    if (!parsed.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid webhook event payload');
    }

    const event = parsed.data;
    const outcome = await withTransaction(this.pool, async (client) => {
      const orderResult = await client.query<{
        id: string;
        status: string;
        payment_status: PaymentStatus;
        total: number;
      }>(
        `SELECT id, status, payment_status, total
         FROM orders
         WHERE id = $1
         FOR UPDATE`,
        [event.data.order_id],
      );

      const order = orderResult.rows[0];
      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
      }

      if (order.total !== event.data.amount) {
        throw new AppError(422, 'AMOUNT_MISMATCH', 'Payment amount does not match order total');
      }

      const inserted = await client.query(
        `INSERT INTO payment_events (event_id, order_id, payload)
         VALUES ($1, $2, $3::jsonb)
         ON CONFLICT (event_id) DO NOTHING`,
        [event.id, order.id, JSON.stringify(event)],
      );

      if (inserted.rowCount === 0) {
        if (this.replayStatus === 409) {
          throw new AppError(409, 'WEBHOOK_REPLAY', 'Payment event already processed');
        }
        return {
          orderId: order.id,
          status: order.status,
          paymentStatus: order.payment_status,
          replayed: true,
        };
      }

      let nextPaymentStatus: PaymentStatus = order.payment_status;
      if (order.status === 'CANCELLED') {
        nextPaymentStatus = 'REFUND_PENDING';
        await client.query(
          `UPDATE orders SET payment_status = 'REFUND_PENDING' WHERE id = $1`,
          [order.id],
        );
        await this.ordersRepo.recordEvent(client, order.id, 'PAYMENT_RECEIVED_AFTER_CANCEL', null, {
          event_id: event.id,
          amount: event.data.amount,
        });
      } else if (order.payment_status === 'PENDING') {
        nextPaymentStatus = 'PAID';
        await client.query(`UPDATE orders SET payment_status = 'PAID' WHERE id = $1`, [order.id]);
        await this.ordersRepo.recordEvent(client, order.id, 'PAYMENT_SUCCEEDED', null, {
          event_id: event.id,
          amount: event.data.amount,
        });
      }

      return {
        orderId: order.id,
        status: order.status,
        paymentStatus: nextPaymentStatus,
        replayed: false,
      };
    });

    if (!outcome.replayed) {
      await this.trackingPublisher
        .publish(outcome.orderId, {
          event: 'status',
          data: {
            order_id: outcome.orderId,
            status: outcome.status,
            payment_status: outcome.paymentStatus,
          },
        })
        .catch(() => undefined);
    }

    return {
      statusCode: 200,
      body: {
        received: true,
        order_id: outcome.orderId,
        payment_status: outcome.paymentStatus,
        replayed: outcome.replayed,
      },
    };
  }
}
