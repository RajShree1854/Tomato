export interface Point {
  lat: number;
  lng: number;
}

export interface TravelConfig {
  roadFactor: number;
  speedKmh: number;
  stopServiceSeconds: number;
}

export interface ActiveStopTask {
  orderId: string;
  pickedUp: boolean;
  restaurant: Point;
  drop: Point;
}

export interface PlannedStop {
  order_id: string;
  type: 'pickup' | 'drop';
  lat: number;
  lng: number;
  eta_seconds: number;
}

const EARTH_RADIUS_KM = 6371;
const DEG_TO_RAD = Math.PI / 180;

export function haversineKm(a: Point, b: Point): number {
  const dLat = (b.lat - a.lat) * DEG_TO_RAD;
  const dLng = (b.lng - a.lng) * DEG_TO_RAD;
  const lat1 = a.lat * DEG_TO_RAD;
  const lat2 = b.lat * DEG_TO_RAD;
  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h = sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLng * sinLng;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function travelSeconds(from: Point, to: Point, cfg: TravelConfig): number {
  const roadKm = haversineKm(from, to) * cfg.roadFactor;
  return Math.max(0, Math.round((roadKm / cfg.speedKmh) * 3600));
}

function evaluateSequence(
  start: Point,
  stops: readonly Omit<PlannedStop, 'eta_seconds'>[],
  cfg: TravelConfig,
): { stops: PlannedStop[]; totalSeconds: number } {
  let cursor = start;
  let elapsed = 0;
  const planned: PlannedStop[] = [];

  for (const stop of stops) {
    elapsed += travelSeconds(cursor, { lat: stop.lat, lng: stop.lng }, cfg);
    if (stop.type === 'pickup') {
      elapsed += cfg.stopServiceSeconds;
    }
    planned.push({ ...stop, eta_seconds: elapsed });
    cursor = { lat: stop.lat, lng: stop.lng };
  }

  return { stops: planned, totalSeconds: elapsed };
}

function makeTaskStops(task: ActiveStopTask): Omit<PlannedStop, 'eta_seconds'>[] {
  const drop: Omit<PlannedStop, 'eta_seconds'> = {
    order_id: task.orderId,
    type: 'drop',
    lat: task.drop.lat,
    lng: task.drop.lng,
  };
  if (task.pickedUp) {
    return [drop];
  }
  return [
    {
      order_id: task.orderId,
      type: 'pickup',
      lat: task.restaurant.lat,
      lng: task.restaurant.lng,
    },
    drop,
  ];
}

export function computeBestRoute(
  start: Point,
  tasks: readonly ActiveStopTask[],
  cfg: TravelConfig,
): { stops: PlannedStop[]; totalSeconds: number } {
  if (tasks.length === 0) {
    return { stops: [], totalSeconds: 0 };
  }

  if (tasks.length === 1) {
    const task = tasks[0];
    if (!task) {
      return { stops: [], totalSeconds: 0 };
    }
    return evaluateSequence(start, makeTaskStops(task), cfg);
  }

  if (tasks.length === 2 && !tasks[0]!.pickedUp && !tasks[1]!.pickedUp) {
    const [p1, d1] = makeTaskStops(tasks[0]!) as [
      Omit<PlannedStop, 'eta_seconds'>,
      Omit<PlannedStop, 'eta_seconds'>,
    ];
    const [p2, d2] = makeTaskStops(tasks[1]!) as [
      Omit<PlannedStop, 'eta_seconds'>,
      Omit<PlannedStop, 'eta_seconds'>,
    ];
    const permutations = [
      [p1, d1, p2, d2],
      [p1, p2, d1, d2],
      [p1, p2, d2, d1],
      [p2, d2, p1, d1],
      [p2, p1, d2, d1],
      [p2, p1, d1, d2],
    ];
    let best = evaluateSequence(start, permutations[0]!, cfg);
    for (let i = 1; i < permutations.length; i += 1) {
      const candidate = evaluateSequence(start, permutations[i]!, cfg);
      if (candidate.totalSeconds < best.totalSeconds) {
        best = candidate;
      }
    }
    return best;
  }

  const remaining = tasks.map((task) => ({
    task,
    pickedUp: task.pickedUp,
    dropped: false,
  }));
  const ordered: Omit<PlannedStop, 'eta_seconds'>[] = [];
  let cursor = start;

  while (remaining.some((item) => !item.dropped)) {
    let bestIdx = -1;
    let bestType: 'pickup' | 'drop' = 'pickup';
    let bestDist = Infinity;
    let bestPoint: Point = cursor;

    for (let i = 0; i < remaining.length; i += 1) {
      const item = remaining[i]!;
      if (item.dropped) {
        continue;
      }
      const nextType = item.pickedUp ? 'drop' : 'pickup';
      const nextPoint = item.pickedUp ? item.task.drop : item.task.restaurant;
      const dist = haversineKm(cursor, nextPoint);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
        bestType = nextType;
        bestPoint = nextPoint;
      }
    }

    const chosen = remaining[bestIdx]!;
    ordered.push({
      order_id: chosen.task.orderId,
      type: bestType,
      lat: bestPoint.lat,
      lng: bestPoint.lng,
    });
    if (bestType === 'pickup') {
      chosen.pickedUp = true;
    } else {
      chosen.dropped = true;
    }
    cursor = bestPoint;
  }

  return evaluateSequence(start, ordered, cfg);
}

export function zoneIdForPoint(point: Point, cellDeg = 0.02): string {
  const row = Math.floor(point.lat / cellDeg);
  const col = Math.floor(point.lng / cellDeg);
  return `${row}:${col}`;
}

export function zoneCenter(zoneId: string, cellDeg = 0.02): Point {
  const [rowStr, colStr] = zoneId.split(':');
  const row = Number(rowStr);
  const col = Number(colStr);
  return {
    lat: (row + 0.5) * cellDeg,
    lng: (col + 0.5) * cellDeg,
  };
}
