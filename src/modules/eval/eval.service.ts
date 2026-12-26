import type { Pool } from 'pg';
import { signAuthToken } from '../../shared/auth.js';
import { withTransaction } from '../../shared/db.js';
import type { Point } from '../../shared/geo.js';

export interface EvalActorsInput {
  riders: number;
  restaurants: number;
  customers: number;
  near: Point;
  rider_capacity: number;
}

export interface EvalActorsResult {
  riders: Array<{ id: string; token: string; capacity: number }>;
  restaurants: Array<{ id: string; token: string }>;
  customers: Array<{ id: string; token: string }>;
}

function randomOffset(base: number, maxDelta: number): number {
  return base + (Math.random() * 2 - 1) * maxDelta;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function generateCoords(near: Point, count: number, maxDeltaDeg: number): { lats: number[]; lngs: number[] } {
  const lats: number[] = [];
  const lngs: number[] = [];
  for (let i = 0; i < count; i += 1) {
    lats.push(clamp(randomOffset(near.lat, maxDeltaDeg), -90, 90));
    lngs.push(clamp(randomOffset(near.lng, maxDeltaDeg), -180, 180));
  }
  return { lats, lngs };
}

export class EvalService {
  constructor(
    private readonly pool: Pool,
    private readonly jwtSecret: string,
  ) {}

  async createActors(input: EvalActorsInput): Promise<EvalActorsResult> {
    const inserted = await withTransaction(this.pool, async (client) => {
      let riderIds: string[] = [];
      if (input.riders > 0) {
        const riderResult = await client.query<{ id: string }>(
          `WITH created AS (
             INSERT INTO users (role)
             SELECT 'rider' FROM generate_series(1, $1::int)
             RETURNING id
           )
           INSERT INTO riders (user_id, capacity)
           SELECT id, $2::int FROM created
           RETURNING user_id AS id`,
          [input.riders, input.rider_capacity],
        );
        riderIds = riderResult.rows.map((row) => row.id);
      }

      let restaurantIds: string[] = [];
      if (input.restaurants > 0) {
        const coords = generateCoords(input.near, input.restaurants, 0.008);
        const restaurantResult = await client.query<{ id: string }>(
          `INSERT INTO users (role, lat, lng)
           SELECT 'restaurant', lat, lng
           FROM unnest($1::double precision[], $2::double precision[]) AS t(lat, lng)
           RETURNING id`,
          [coords.lats, coords.lngs],
        );
        restaurantIds = restaurantResult.rows.map((row) => row.id);
      }

      let customerIds: string[] = [];
      if (input.customers > 0) {
        const coords = generateCoords(input.near, input.customers, 0.012);
        const customerResult = await client.query<{ id: string }>(
          `INSERT INTO users (role, lat, lng)
           SELECT 'customer', lat, lng
           FROM unnest($1::double precision[], $2::double precision[]) AS t(lat, lng)
           RETURNING id`,
          [coords.lats, coords.lngs],
        );
        customerIds = customerResult.rows.map((row) => row.id);
      }

      return { riderIds, restaurantIds, customerIds };
    });

    const [riders, restaurants, customers] = await Promise.all([
      Promise.all(
        inserted.riderIds.map(async (id) => ({
          id,
          token: await signAuthToken({ sub: id, role: 'rider' }, this.jwtSecret),
          capacity: input.rider_capacity,
        })),
      ),
      Promise.all(
        inserted.restaurantIds.map(async (id) => ({
          id,
          token: await signAuthToken({ sub: id, role: 'restaurant' }, this.jwtSecret),
        })),
      ),
      Promise.all(
        inserted.customerIds.map(async (id) => ({
          id,
          token: await signAuthToken({ sub: id, role: 'customer' }, this.jwtSecret),
        })),
      ),
    ]);

    return { riders, restaurants, customers };
  }
}
