import type { UserRole } from '../../shared/auth.js';

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'READY'
  | 'PICKED_UP'
  | 'DELIVERED'
  | 'CANCELLED';

export type PaymentStatus = 'PENDING' | 'PAID' | 'REFUND_PENDING';

export type ActorRelation =
  | 'owning_customer'
  | 'owning_restaurant'
  | 'assigned_rider'
  | 'admin';

export interface TransitionRule {
  from: OrderStatus;
  to: OrderStatus;
  allowedActors: readonly ActorRelation[];
  requiresPaid: boolean;
  requiresAssignedRider: boolean;
}

export const ORDER_TRANSITIONS: readonly TransitionRule[] = [
  {
    from: 'PLACED',
    to: 'ACCEPTED',
    allowedActors: ['owning_restaurant'],
    requiresPaid: true,
    requiresAssignedRider: false,
  },
  {
    from: 'ACCEPTED',
    to: 'READY',
    allowedActors: ['owning_restaurant'],
    requiresPaid: false,
    requiresAssignedRider: false,
  },
  {
    from: 'READY',
    to: 'PICKED_UP',
    allowedActors: ['assigned_rider'],
    requiresPaid: false,
    requiresAssignedRider: true,
  },
  {
    from: 'PICKED_UP',
    to: 'DELIVERED',
    allowedActors: ['assigned_rider'],
    requiresPaid: false,
    requiresAssignedRider: true,
  },
  {
    from: 'PLACED',
    to: 'CANCELLED',
    allowedActors: ['owning_customer', 'owning_restaurant', 'admin'],
    requiresPaid: false,
    requiresAssignedRider: false,
  },
  {
    from: 'ACCEPTED',
    to: 'CANCELLED',
    allowedActors: ['owning_restaurant', 'admin'],
    requiresPaid: false,
    requiresAssignedRider: false,
  },
  {
    from: 'READY',
    to: 'CANCELLED',
    allowedActors: ['admin'],
    requiresPaid: false,
    requiresAssignedRider: false,
  },
];

const transitionMap = new Map<string, TransitionRule>(
  ORDER_TRANSITIONS.map((rule) => [`${rule.from}->${rule.to}`, rule]),
);

export function findTransitionRule(from: OrderStatus, to: OrderStatus): TransitionRule | null {
  return transitionMap.get(`${from}->${to}`) ?? null;
}

export function isTerminalStatus(status: OrderStatus): boolean {
  return status === 'DELIVERED' || status === 'CANCELLED';
}

export function actorMatchesOrder(
  allowed: readonly ActorRelation[],
  actorId: string,
  role: UserRole,
  order: { customerId: string; restaurantId: string; riderId: string | null },
): boolean {
  for (const relation of allowed) {
    if (relation === 'admin' && role === 'admin') {
      return true;
    }
    if (relation === 'owning_customer' && role === 'customer' && actorId === order.customerId) {
      return true;
    }
    if (
      relation === 'owning_restaurant' &&
      role === 'restaurant' &&
      actorId === order.restaurantId
    ) {
      return true;
    }
    if (relation === 'assigned_rider' && role === 'rider' && actorId === order.riderId) {
      return true;
    }
  }
  return false;
}
