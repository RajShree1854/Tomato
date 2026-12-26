import { createHmac, randomUUID } from 'node:crypto';
import pg from 'pg';

const { Pool } = pg;

interface SimConfig {
  baseUrl: string;
  webhookSecret: string;
  databaseUrl: string | undefined;
  evalMode: boolean;
  totalOrders: number;
  riderCount: number;
  durationMs: number;
  riderCapacity: number;
}

interface ActorsResponse {
  riders: Array<{ id: string; token: string; capacity: number }>;
  restaurants: Array<{ id: string; token: string }>;
  customers: Array<{ id: string; token: string }>;
}

interface SimRider {
  id: string;
  token: string;
  lat: number;
  lng: number;
  active: boolean;
}

function parseArg(args: readonly string[], name: string): string | undefined {
  const prefix = `--${name}=`;
  const match = args.find((arg) => arg.startsWith(prefix));
  return match ? match.slice(prefix.length) : undefined;
}

function buildConfig(): SimConfig {
  const args = process.argv.slice(2);
  const evalMode = args.includes('--eval');
  const baseUrl = (parseArg(args, 'url') ?? process.env['API_URL'] ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
  const webhookSecret = parseArg(args, 'webhook-secret') ?? process.env['WEBHOOK_SECRET'] ?? '';
  if (!webhookSecret) {
    throw new Error('WEBHOOK_SECRET env var or --webhook-secret=<value> is required');
  }
  const totalOrders = Number(parseArg(args, 'orders') ?? (evalMode ? '300' : '200'));
  const riderCount = Number(parseArg(args, 'riders') ?? '100');
  const durationMs = evalMode ? 120_000 : 60_000;
  return {
    baseUrl,
    webhookSecret,
    databaseUrl: parseArg(args, 'database-url') ?? process.env['DATABASE_URL'],
    evalMode,
    totalOrders,
    riderCount,
    durationMs,
    riderCapacity: 2,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function signWebhook(rawBody: string, secret: string): string {
  const t = Math.floor(Date.now() / 1000);
  const sig = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${sig}`;
}

function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index] ?? null;
}

async function requestJson<T>(
  url: string,
  init: RequestInit,
): Promise<{ status: number; data: T }> {
  const response = await fetch(url, init);
  const text = await response.text();
  const data = (text.length > 0 ? JSON.parse(text) : null) as T;
  return { status: response.status, data };
}

async function runInvariantChecks(databaseUrl: string): Promise<{ ok: boolean; details: string[] }> {
  const pool = new Pool({ connectionString: databaseUrl });
  const details: string[] = [];
  try {
    const doubleOffers = await pool.query<{ order_id: string }>(
      `SELECT order_id
       FROM offers
       WHERE status IN ('PENDING', 'ACCEPTED')
       GROUP BY order_id
       HAVING count(*) > 1`,
    );
    const overCapacity = await pool.query<{ user_id: string }>(
      `SELECT r.user_id
       FROM riders r
       JOIN orders o ON o.rider_id = r.user_id
       WHERE o.status IN ('READY', 'PICKED_UP')
       GROUP BY r.user_id, r.capacity
       HAVING count(*) > r.capacity`,
    );
    const counts = await pool.query<{
        ready_unassigned: string;
        pending_offers: string;
        expired_offers: string;
      }>(
        `SELECT
         (SELECT count(*)::text FROM orders WHERE status = 'READY' AND rider_id IS NULL) AS ready_unassigned,
         (SELECT count(*)::text FROM offers WHERE status = 'PENDING') AS pending_offers,
         (SELECT count(*)::text FROM offers WHERE status = 'EXPIRED') AS expired_offers`,
      );

    if (doubleOffers.rows.length > 0) {
      details.push(`VIOLATION: ${doubleOffers.rows.length} orders have multiple live offers`);
    }
    if (overCapacity.rows.length > 0) {
      details.push(`VIOLATION: ${overCapacity.rows.length} riders exceed capacity`);
    }
    const summary = counts.rows[0];
    details.push(`expired_offers=${summary?.expired_offers ?? '0'}`);
    details.push(`pending_offers=${summary?.pending_offers ?? '0'}`);
    details.push(`ready_unassigned=${summary?.ready_unassigned ?? '0'}`);
    return {
      ok: doubleOffers.rows.length === 0 && overCapacity.rows.length === 0,
      details,
    };
  } finally {
    await pool.end();
  }
}

async function main(): Promise<void> {
  const config = buildConfig();
  const center = { lat: 23.67, lng: 86.15 };

  const actorsRes = await requestJson<ActorsResponse>(`${config.baseUrl}/api/eval/actors`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      riders: config.riderCount,
      restaurants: 10,
      customers: 50,
      near: center,
      rider_capacity: config.riderCapacity,
    }),
  });
  if (actorsRes.status !== 200) {
    throw new Error(`Failed to seed actors: HTTP ${actorsRes.status}`);
  }

  const riders: SimRider[] = actorsRes.data.riders.map((rider, index) => ({
    id: rider.id,
    token: rider.token,
    lat: center.lat + ((index % 10) - 5) * 0.001,
    lng: center.lng + (Math.floor(index / 10) - 5) * 0.001,
    active: true,
  }));

  const restaurants = actorsRes.data.restaurants;
  const customers = actorsRes.data.customers;
  const riderTokenMap = new Map(riders.map((rider) => [rider.id, rider.token]));
  const assignLatenciesMs: number[] = [];
  const createdOrderIds = new Set<string>();
  const deliveredOrderIds = new Set<string>();
  const orderReadyAt = new Map<string, number>();
  const pendingDeliveries = new Set<string>();
  const errors: string[] = [];
  let acceptConflicts = 0;
  let stopRiders = false;

  const pingRider = async (rider: SimRider): Promise<void> => {
    rider.lat += (Math.random() - 0.5) * 0.0004;
    rider.lng += (Math.random() - 0.5) * 0.0004;
      const response = await fetch(`${config.baseUrl}/api/riders/${rider.id}/location`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${rider.token}`,
        },
        body: JSON.stringify({ lat: rider.lat, lng: rider.lng }),
      });
      if(!response.ok) {
      errors.push(`ping failed rider=${rider.id} status=${response.status}`);
    }
  };

  await Promise.all(riders.map((rider) => pingRider(rider)));

  const completeDelivery = async (riderId: string, orderId: string): Promise<void> => {
    const token = riderTokenMap.get(riderId);
    if (!token) {
      return;
    }
    try {
      await sleep(800 + Math.random() * 1200);
      const pickup = await fetch(`${config.baseUrl}/api/orders/${orderId}/status`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ status: 'PICKED_UP' }),
      });
      if (!pickup.ok) {
        errors.push(`pickup failed order=${orderId} status=${pickup.status}`);
        return;
      }

      await sleep(1200 + Math.random() * 1500);
      const deliver = await fetch(`${config.baseUrl}/api/orders/${orderId}/status`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ status: 'DELIVERED' }),
      });
      if (!deliver.ok) {
        errors.push(`deliver failed order=${orderId} status=${deliver.status}`);
        return;
      }
      deliveredOrderIds.add(orderId);
    } finally {
      pendingDeliveries.delete(orderId);
    }
  };

  const riderLoops = riders.map(async (rider, index) => {
    await sleep((index % 20) * 150);
    let lastPingAt = Date.now();
    while (!stopRiders) {
      try {
        if (Date.now() - lastPingAt >= 5000) {
          await pingRider(rider);
          lastPingAt = Date.now();
        }
        const offersRes = await requestJson<{
          offers: Array<{ offer_id: string; order_id: string }>;
        }>(`${config.baseUrl}/api/riders/${rider.id}/offers`, {
          headers: { Authorization: `Bearer ${rider.token}` },
        });
        if (offersRes.status === 200) {
          for (const offer of offersRes.data.offers) {
            if (!createdOrderIds.has(offer.order_id)) {
              continue;
            }
            const acceptRes = await fetch(
              `${config.baseUrl}/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
              {
                method: 'POST',
                headers: { Authorization: `Bearer ${rider.token}` },
              },
            );
            if (acceptRes.status === 200) {
              const readyTs = orderReadyAt.get(offer.order_id);
              if (readyTs !== undefined) {
                assignLatenciesMs.push(Date.now() - readyTs);
              }
              if (!pendingDeliveries.has(offer.order_id) && !deliveredOrderIds.has(offer.order_id)) {
                pendingDeliveries.add(offer.order_id);
                void completeDelivery(rider.id, offer.order_id);
              }
            } else if (acceptRes.status === 409) {
              acceptConflicts += 1;
            }
          }
        } else {
          errors.push(`offers poll failed rider=${rider.id} status=${offersRes.status}`);
        }
      } catch (error) {
        errors.push(`rider loop error: ${error instanceof Error ? error.message : String(error)}`);
      }
      await sleep(2500);
    }
  });

  const intervalMs = Math.max(50, Math.floor(config.durationMs / Math.max(1, config.totalOrders)));
  const launchPromises: Array<Promise<void>> = [];

  for (let i = 0; i < config.totalOrders; i += 1) {
    const restaurant = restaurants[i % restaurants.length]!;
    const customer = customers[i % customers.length]!;

    const task = (async () => {
      try {
        const orderRes = await requestJson<{ id: string; total: number }>(
          `${config.baseUrl}/api/orders`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${customer.token}`,
              'Idempotency-Key': randomUUID(),
            },
            body: JSON.stringify({
              restaurant_id: restaurant.id,
              items: [{ name: 'Meal', qty: 1, price: 250 }],
            }),
          },
        );
        if (orderRes.status !== 200 && orderRes.status !== 201) {
          errors.push(`create order failed status=${orderRes.status}`);
          return;
        }
        const orderId = orderRes.data.id;
        createdOrderIds.add(orderId);

        const rawWebhook = JSON.stringify({
          id: `evt_${randomUUID()}`,
          type: 'payment.succeeded',
          data: { order_id: orderId, amount: orderRes.data.total },
        });
        const webhookRes = await fetch(`${config.baseUrl}/api/payments/webhook`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Signature': signWebhook(rawWebhook, config.webhookSecret),
          },
          body: rawWebhook,
        });
        if (!webhookRes.ok) {
          errors.push(`webhook failed order=${orderId} status=${webhookRes.status}`);
          return;
        }

        const acceptRes = await fetch(`${config.baseUrl}/api/orders/${orderId}/status`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${restaurant.token}`,
          },
          body: JSON.stringify({ status: 'ACCEPTED' }),
        });
        if (!acceptRes.ok) {
          errors.push(`restaurant accept failed order=${orderId} status=${acceptRes.status}`);
          return;
        }

        orderReadyAt.set(orderId, Date.now());
        const readyRes = await fetch(`${config.baseUrl}/api/orders/${orderId}/status`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${restaurant.token}`,
          },
          body: JSON.stringify({ status: 'READY' }),
        });
        if (!readyRes.ok) {
          errors.push(`ready failed order=${orderId} status=${readyRes.status}`);
        }
      } catch (error) {
        errors.push(`order flow error: ${error instanceof Error ? error.message : String(error)}`);
      }
    })();

    launchPromises.push(task);
    await sleep(intervalMs);
  }

  await Promise.all(launchPromises);

  const deadline = Date.now() + 90_000;
  while (
    (deliveredOrderIds.size < config.totalOrders || pendingDeliveries.size > 0) &&
    Date.now() < deadline
  ) {
    await sleep(1000);
  }

  stopRiders = true;
  await Promise.allSettled(riderLoops);

  const dbCheck = config.databaseUrl
    ? await runInvariantChecks(config.databaseUrl)
    : { ok: true, details: ['db_invariants=skipped (DATABASE_URL not set)'] };

  const p50 = percentile(assignLatenciesMs, 50);
  const p95 = percentile(assignLatenciesMs, 95);
  const deliveredCount = deliveredOrderIds.size;
  const passed =
    errors.length === 0 &&
    deliveredCount === config.totalOrders &&
    dbCheck.ok;

  process.stdout.write(
    `${JSON.stringify(
      {
        mode: config.evalMode ? 'eval' : 'standard',
        orders_total: config.totalOrders,
        orders_delivered: deliveredCount,
        accept_conflicts_409: acceptConflicts,
        time_to_assign_p50_ms: p50,
        time_to_assign_p95_ms: p95,
        error_count: errors.length,
        errors_sample: errors.slice(0, 10),
        invariants: dbCheck.details,
        result: passed ? 'PASS' : 'FAIL',
      },
      null,
      2,
    )}\n`,
  );

  if (!passed) {
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
