import type { Pool } from 'pg';
import { AppError } from '../../shared/errors.js';
import type { OrderReader, OrderWithRestaurant } from '../orders/orders.repository.js';
import type { OrderStatus } from '../orders/stateMachine.js';
import type { LocationStore } from '../riders/locationStore.js';
import type { EtaService } from '../tracking/eta.service.js';
import { classifyDelay, type DelayClassification } from './delayClassifier.js';
import type { LlmClient, ReadOnlyTool } from './llmClient.js';

export interface SupportAskInput {
  question: string;
  orderId?: string | undefined;
}

export interface SupportAskResult {
  answer: string;
  order_id: string;
  status: OrderStatus;
  eta_seconds: number;
  delay: DelayClassification;
  source: 'llm' | 'rules';
}

const STATUS_MENTION_PATTERNS: ReadonlyArray<{ status: OrderStatus; pattern: RegExp }> = [
  { status: 'PLACED', pattern: /\bPLACED\b/i },
  { status: 'ACCEPTED', pattern: /\bACCEPTED\b/i },
  { status: 'READY', pattern: /\bREADY\b/i },
  { status: 'PICKED_UP', pattern: /\bPICKED[_ ]UP\b/i },
  { status: 'DELIVERED', pattern: /\bDELIVERED\b/i },
  { status: 'CANCELLED', pattern: /\bCANCELL?ED\b/i },
];

export function hasContradictingStatus(text: string, actualStatus: OrderStatus): boolean {
  for (const entry of STATUS_MENTION_PATTERNS) {
    if (entry.status !== actualStatus && entry.pattern.test(text)) {
      return true;
    }
  }
  return false;
}

function buildRuleAnswer(
  order: OrderWithRestaurant,
  etaSeconds: number,
  delay: DelayClassification,
): string {
  const etaMinutes = Math.max(0, Math.ceil(etaSeconds / 60));
  if (order.status === 'DELIVERED') {
    return `Your order ${order.id} has status DELIVERED.`;
  }
  if (order.status === 'CANCELLED') {
    return `Your order ${order.id} has status CANCELLED (payment status: ${order.payment_status}).`;
  }
  if (delay.reason !== 'ON_TIME') {
    return `Your order ${order.id} is currently ${order.status} with an estimated ETA of ${etaMinutes} min. Delay reason: ${delay.reason} — ${delay.detail}.`;
  }
  return `Your order ${order.id} is currently ${order.status} and on track, with an estimated ETA of ${etaMinutes} min.`;
}

export class SupportService {
  constructor(
    private readonly pool: Pool,
    private readonly orderReader: OrderReader,
    private readonly locationStore: LocationStore,
    private readonly etaService: EtaService,
    private readonly llmClient: LlmClient | null,
    private readonly offlineThresholdSeconds: number,
  ) {}

  private async loadDelayFacts(order: OrderWithRestaurant, nowMs: number) {
    const [paymentRes, eventsRes, offersRes, riderPos] = await Promise.all([
      this.pool.query<{ paid_at: Date | null }>(
        `SELECT MIN(received_at) AS paid_at FROM payment_events WHERE order_id = $1`,
        [order.id],
      ),
      this.pool.query<{
        type: string;
        data: Record<string, unknown> | null;
        at: Date;
      }>(
        `SELECT type, data, at FROM order_events WHERE order_id = $1 ORDER BY at ASC, id ASC`,
        [order.id],
      ),
      this.pool.query<{
        has_live_pending: boolean;
        expired_count: number;
      }>(
        `SELECT
           COALESCE(bool_or(status = 'PENDING' AND expires_at > now()), false) AS has_live_pending,
           COUNT(*) FILTER (WHERE status = 'EXPIRED')::int AS expired_count
         FROM offers
         WHERE order_id = $1`,
        [order.id],
      ),
      order.rider_id ? this.locationStore.getPosition(order.rider_id) : Promise.resolve(null),
    ]);

    let acceptedAtMs: number | null = null;
    let offerAcceptedAtMs: number | null = null;
    let pickedUpAtMs: number | null = null;
    let pickupEtaSeconds: number | null = null;

    for (const event of eventsRes.rows) {
      if (event.type === 'STATUS_CHANGED' && event.data?.['to'] === 'ACCEPTED') {
        acceptedAtMs = event.at.getTime();
      }
      if (event.type === 'OFFER_ACCEPTED') {
        offerAcceptedAtMs = event.at.getTime();
      }
      if (event.type === 'STATUS_CHANGED' && event.data?.['to'] === 'PICKED_UP') {
        pickedUpAtMs = event.at.getTime();
        const rawEta = event.data['eta_seconds'];
        if (typeof rawEta === 'number' && Number.isFinite(rawEta)) {
          pickupEtaSeconds = rawEta;
        }
      }
    }

    const offerRow = offersRes.rows[0];
    return {
      status: order.status,
      paymentStatus: order.payment_status,
      riderId: order.rider_id,
      riderLastSeenMs: riderPos ? riderPos.atMs : null,
      hasLivePendingOffer: Boolean(offerRow?.has_live_pending),
      expiredOffersCount: Number(offerRow?.expired_count ?? 0),
      createdAtMs: order.created_at.getTime(),
      paidAtMs: paymentRes.rows[0]?.paid_at ? paymentRes.rows[0].paid_at.getTime() : null,
      acceptedAtMs,
      readyAtMs: order.ready_at ? order.ready_at.getTime() : null,
      offerAcceptedAtMs,
      pickedUpAtMs,
      pickupEtaSeconds,
      offlineThresholdSeconds: this.offlineThresholdSeconds,
      nowMs,
    };
  }

  async ask(customerId: string, input: SupportAskInput): Promise<SupportAskResult> {
    const order = input.orderId
      ? await this.orderReader.getForCustomer(input.orderId, customerId)
      : await this.orderReader.getLatestForCustomer(customerId);

    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }

    const now = new Date();
    const delayFacts = await this.loadDelayFacts(order, now.getTime());
    const delay = classifyDelay(delayFacts);
    const etaSeconds = await this.etaService.estimate(
      {
        id: order.id,
        status: order.status,
        riderId: order.rider_id,
        restaurant: { lat: order.restaurant_lat, lng: order.restaurant_lng },
        drop: { lat: order.drop_lat, lng: order.drop_lng },
        acceptedAt: delayFacts.acceptedAtMs !== null ? new Date(delayFacts.acceptedAtMs) : null,
      },
      undefined,
      now,
    );

    const fallbackAnswer = buildRuleAnswer(order, etaSeconds, delay);
    if (!this.llmClient) {
      return {
        answer: fallbackAnswer,
        order_id: order.id,
        status: order.status,
        eta_seconds: etaSeconds,
        delay,
        source: 'rules',
      };
    }

    const tools: ReadOnlyTool[] = [
      {
        name: 'get_order',
        description: 'Get authoritative order status, payment status, ETA, and delay reason',
        parameters: { type: 'object', properties: {} },
        execute: async () => {
          const fresh = await this.orderReader.getForCustomer(order.id, customerId);
          if (!fresh) {
            return { error: 'Order not found' };
          }
          return {
            order_id: fresh.id,
            status: fresh.status,
            payment_status: fresh.payment_status,
            rider_id: fresh.rider_id,
            total: fresh.total,
            eta_seconds: etaSeconds,
            delay,
          };
        },
      },
      {
        name: 'get_order_timeline',
        description: 'Get chronological order events for this customer order',
        parameters: { type: 'object', properties: {} },
        execute: async () => {
          const events = await this.orderReader.getTimeline(order.id, customerId);
          return events.map((event) => ({
            type: event.type,
            data: event.data,
            at: event.at.toISOString(),
          }));
        },
      },
      {
        name: 'get_rider_position',
        description: 'Get the latest known rider coordinates and timestamp if assigned',
        parameters: { type: 'object', properties: {} },
        execute: async () => {
          if (!order.rider_id) {
            return { assigned: false };
          }
          const pos = await this.locationStore.getPosition(order.rider_id);
          if (!pos) {
            return { assigned: true, position: null };
          }
          return {
            assigned: true,
            position: {
              lat: pos.lat,
              lng: pos.lng,
              at: new Date(pos.atMs).toISOString(),
            },
          };
        },
      },
    ];

    const systemPrompt =
      'You are Tomato Live customer support. Always call tools before answering. Only state the exact order status returned by get_order. Never invent statuses, ETAs, or delay causes. Keep responses concise (1-3 sentences).';

    try {
      const candidate = await this.llmClient.answer(input.question, systemPrompt, tools);
      if (hasContradictingStatus(candidate, order.status)) {
        return {
          answer: fallbackAnswer,
          order_id: order.id,
          status: order.status,
          eta_seconds: etaSeconds,
          delay,
          source: 'rules',
        };
      }
      return {
        answer: candidate,
        order_id: order.id,
        status: order.status,
        eta_seconds: etaSeconds,
        delay,
        source: 'llm',
      };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      process.stderr.write(`${JSON.stringify({ level: 'warn', source: 'support-llm', msg: reason })}\n`);
      return {
        answer: fallbackAnswer,
        order_id: order.id,
        status: order.status,
        eta_seconds: etaSeconds,
        delay,
        source: 'rules',
      };
    }
  }
}
