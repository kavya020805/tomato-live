import type { StateEvent } from '../replay/state.ts';

/** Plain words for each recorded event. */
export function describe(event: StateEvent): string {
  switch (event.type) {
    case 'order_created':
      return 'Order placed';
    case 'payment_confirmed':
      return 'Payment confirmed';
    case 'order_accepted':
      return 'Accepted by the restaurant';
    case 'order_ready':
      return 'Ready for pickup';
    case 'offer_observed':
      return `Offered to ${event.rider}`;
    case 'assignment_accepted':
      return `Accepted by ${event.rider}`;
    case 'route_confirmed':
      return 'Shared route confirmed';
    case 'order_picked_up':
      return `Picked up by ${event.rider}`;
    case 'order_delivered':
      return `Delivered by ${event.rider}`;
    case 'order_cancelled':
      return 'Cancelled';
    case 'eta_observed':
      return 'Estimate received';
    case 'surge_snapshot':
      return 'Pressure measured';
    case 'rate_limited':
      return 'Request limited';
    case 'fault_injected':
      return 'Fault injected by the simulator';
    case 'run_stopping':
      return 'Simulation ended';
  }
}

/** Frequent measurements would bury the events that change something. */
export const isMilestone = ({ type }: StateEvent) =>
  type !== 'eta_observed' && type !== 'surge_snapshot';
