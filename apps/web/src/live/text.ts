import type { ApiError } from '../api/http.ts';
import type { Eta, Order, OrderStatus } from '../api/types.ts';
import type { Connection } from '../api/sse.ts';
import type { Stage } from '../replay/selectors.ts';
import { minutes, plural, span } from '../ui/format.ts';
import { rupees, type LiveOrder, type Step } from './model.ts';
import type { Problem } from './Demo.ts';

export const statusNames: Record<OrderStatus, string> = {
  PLACED: 'Placed',
  ACCEPTED: 'Preparing',
  READY: 'Ready',
  PICKED_UP: 'On the way',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled',
};

/** The shared stage of an order, or null before the kitchen has it. */
export function liveStage(live: LiveOrder): Stage | null {
  switch (live.order.status) {
    case 'PLACED':
      return null;
    case 'ACCEPTED':
      return 'kitchen';
    case 'READY':
      return live.riderId ? 'assigned' : 'waiting';
    case 'PICKED_UP':
      return 'onway';
    case 'DELIVERED':
      return 'delivered';
    case 'CANCELLED':
      return 'cancelled';
  }
}

export const connectionNames: Record<Connection, string> = {
  connecting: 'Connecting',
  live: 'Connected',
  reconnecting: 'Reconnecting',
  closed: 'Finished',
};

export type RoleTab = 'customer' | 'restaurant' | 'rider' | 'support' | 'log';

type StepText = {
  role: RoleTab;
  title: string;
  /** What really happens on the server. */
  detail: string;
  action: string;
};

export function stepText(step: Step, order: Order | undefined): StepText {
  switch (step) {
    case 'order':
      return {
        role: 'customer',
        title: 'The customer places an order',
        detail:
          'A real checkout with an idempotency key, so a repeated request never orders twice.',
        action: 'Place order',
      };
    case 'pay':
      return {
        role: 'customer',
        title: 'The customer pays',
        detail:
          'The server signs a mock payment, and the normal webhook verifies and settles it.',
        action: order ? `Pay ${rupees(order.total)}` : 'Pay',
      };
    case 'accept':
      return {
        role: 'restaurant',
        title: 'The restaurant accepts',
        detail: 'The server allows this only now that the order is paid.',
        action: 'Accept order',
      };
    case 'ready':
      return {
        role: 'restaurant',
        title: 'The food is ready',
        detail: 'Marking it ready puts the order in the dispatch queue.',
        action: 'Mark ready',
      };
    case 'online':
      return {
        role: 'rider',
        title: 'The rider goes online',
        detail:
          'A synthetic position through the normal location endpoint. Your own location is never used.',
        action: 'Go online',
      };
    case 'offer':
      return {
        role: 'rider',
        title: 'Dispatch looks for a rider',
        detail:
          'A background worker searches the queue and reserves one rider.',
        action: 'Waiting for the worker',
      };
    case 'take':
      return {
        role: 'rider',
        title: 'The rider has an offer',
        detail: 'Accepting it takes one of the rider’s two delivery slots.',
        action: 'Accept offer',
      };
    case 'approach':
      return {
        role: 'rider',
        title: 'The rider rides to the restaurant',
        detail: 'One synthetic position every five seconds, about 43 km/h.',
        action: 'Start riding',
      };
    case 'collect':
      return {
        role: 'rider',
        title: 'The rider is at the restaurant',
        detail: 'Collecting the food ends the kitchen’s part.',
        action: 'Confirm pickup',
      };
    case 'ride':
      return {
        role: 'customer',
        title: 'The food is on its way',
        detail:
          'The customer’s stream receives every position and a new estimate.',
        action: 'Start riding',
      };
    case 'deliver':
      return {
        role: 'rider',
        title: 'The rider is at the door',
        detail: 'Delivering completes the order and gives the slot back.',
        action: 'Confirm delivery',
      };
  }
}

/** The estimate as a person would say it, or why there is none. */
export function etaText(eta: Eta | null): {
  value: string | null;
  range: string | null;
  note: string;
} {
  if (!eta) return { value: null, range: null, note: 'No estimate yet.' };
  if (eta.stage === 'DELIVERED')
    return { value: null, range: null, note: 'The order has arrived.' };
  if (eta.stage === 'CANCELLED')
    return {
      value: null,
      range: null,
      note: 'A cancelled order has no estimate.',
    };
  if (eta.method === 'UNAVAILABLE' || eta.remaining_seconds === null) {
    const notes: Record<string, string> = {
      PAYMENT_REQUIRED: 'An estimate follows once the order is paid.',
      GPS_MISSING: 'No estimate, because the rider has not sent a position.',
      RIDER_OFFLINE: 'No estimate, because the rider’s position is too old.',
      MISSING_EVIDENCE: 'There is not enough evidence for an estimate.',
    };
    return {
      value: null,
      range: null,
      note: notes[eta.reason ?? ''] ?? 'No estimate is available right now.',
    };
  }
  const from = minutes(eta.lower_seconds ?? eta.remaining_seconds);
  const to = minutes(eta.upper_seconds ?? eta.remaining_seconds);
  return {
    value: `${minutes(eta.remaining_seconds)} min`,
    range: from === to ? null : `${from} to ${to} min`,
    note:
      eta.reason === 'STALLED'
        ? 'The rider has not moved for a while, so this may take longer.'
        : `An estimate from distance and stage, with ${eta.confidence === 'MEDIUM' ? 'medium' : 'low'} confidence.`,
  };
}

/** What went wrong, and what a person can do about it. */
export function problemText({ action, error }: Problem): {
  title: string;
  detail: string;
} {
  return errorText(error, action);
}

export function errorText(
  error: ApiError,
  action = '',
): { title: string; detail: string } {
  if (error.status === 0)
    return error.code === 'TRACKING_LOST'
      ? {
          title: 'Live tracking stopped',
          detail: 'Several attempts to reconnect failed. The order is safe.',
        }
      : {
          title: 'The server cannot be reached',
          detail:
            'Nothing was lost. Trying again is safe, even for the checkout.',
        };
  if (error.status === 429)
    return {
      title: 'Too many requests',
      detail: error.retryAfter
        ? `The server asks for a pause of ${plural(error.retryAfter, 'second')}.`
        : 'The server asks for a short pause.',
    };
  if (error.code === 'DEMO_BUSY')
    return {
      title: 'Every demonstration is taken',
      detail:
        'The server limits how many run at once. One ends within half an hour, usually sooner.',
    };
  if (error.code === 'OFFER_UNAVAILABLE' || error.code === 'OFFER_NOT_FOUND')
    return {
      title: 'This offer has expired',
      detail: 'The worker makes a new one while the rider stays online.',
    };
  if (error.status === 503)
    return {
      title:
        action === 'ask'
          ? 'Support is busy right now'
          : 'The server is not ready',
      detail: 'Please try again in a moment.',
    };
  return { title: 'The server refused this', detail: error.message };
}

const evidenceNames: Record<string, string> = {
  get_order_status: 'order status',
  get_order_timeline: 'timeline',
  get_rider_location: 'rider position',
  get_delivery_eta: 'arrival estimate',
  get_dispatch_history: 'dispatch history',
  classify_delay_reason: 'delay check',
};

/** Which records an answer was built from, in the words of the page. */
export const evidenceText = (tools: readonly string[]) =>
  `Checked ${tools.map((name) => evidenceNames[name] ?? 'order record').join(', ')}`;

/** Riders count as offline after a minute without a position. */
export const staleAfterMs = 60_000;

export const sessionLeft = (expires: string, now: number) => {
  const seconds = Math.max(0, (Date.parse(expires) - now) / 1000);
  return seconds > 0 ? `${span(seconds)} left` : 'Over';
};
