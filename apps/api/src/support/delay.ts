import { etaConfig, movementConfig } from '../eta/config.ts';
import { locationFreshSeconds } from '../location/service.ts';
import { elapsed, type Evidence } from './evidence.ts';

const actions = {
  PAYMENT_PENDING: 'Check settlement evidence',
  RESTAURANT_ACCEPTANCE_DELAY: 'Check restaurant acknowledgement',
  PREPARATION_DELAY: 'Check preparation progress',
  DISPATCH_WAIT: 'Monitor dispatch',
  OFFER_TIMEOUT: 'Review offer rotation',
  RIDER_OFFLINE: 'Check location connectivity',
  PICKUP_DELAY: 'Check collection progress',
  MOVEMENT_STALLED: 'Check recent movement',
  WITHIN_ALLOWANCE: 'Monitor stage',
  UNKNOWN: 'Review available evidence',
  DELIVERED: 'None',
  CANCELLED: 'Check cancellation record',
} as const;
export type Code = keyof typeof actions;
export const codes = Object.keys(actions) as Code[];

export function classify({
  order,
  timeline,
  dispatch,
  location,
  eta,
}: Evidence) {
  const stage = eta.stage;
  const event = (status: typeof order.status) =>
    timeline.events.find((e) => e.status === status)?.occurred_at;
  const since =
    stage === 'AWAITING_ACCEPTANCE'
      ? timeline.paid
      : stage === 'TO_RESTAURANT'
        ? timeline.assigned
        : event(order.status);
  const seconds = elapsed(order.as_of, since);
  const result = (
    code: Code,
    is_delayed: boolean | null,
    threshold_seconds: number | null = null,
    observed_seconds = seconds,
  ) =>
    Object.freeze({
      code,
      stage,
      is_delayed,
      observed_seconds,
      threshold_seconds,
      quality:
        code === 'UNKNOWN' || observed_seconds === null
          ? 'LIMITED'
          : threshold_seconds === null
            ? 'OBSERVED'
            : 'HEURISTIC',
      action: order.refund_required
        ? 'Review refund requirement'
        : actions[code],
    });
  const timed = (
    limit: number,
    code: Code,
    normal: Code = 'WITHIN_ALLOWANCE',
  ) =>
    seconds === null
      ? result('UNKNOWN', null)
      : result(seconds >= limit ? code : normal, seconds >= limit, limit);
  switch (stage) {
    case 'DELIVERED':
    case 'CANCELLED':
      return result(stage, null, null, elapsed(since ?? '', timeline.created));
    case 'AWAITING_PAYMENT':
      return result(
        order.payment === 'PENDING' ? 'PAYMENT_PENDING' : 'UNKNOWN',
        null,
      );
    case 'AWAITING_ACCEPTANCE':
      return timed(etaConfig.acceptanceSeconds, 'RESTAURANT_ACCEPTANCE_DELAY');
    case 'PREPARING':
      return timed(etaConfig.preparationSeconds, 'PREPARATION_DELAY');
    case 'AWAITING_RIDER':
      if (!dispatch.searching) return result('UNKNOWN', null);
      return timed(
        etaConfig.dispatchSeconds,
        dispatch.expired ? 'OFFER_TIMEOUT' : 'DISPATCH_WAIT',
        'DISPATCH_WAIT',
      );
    case 'TO_RESTAURANT':
    case 'TO_CUSTOMER': {
      // A direct pickup allowance cannot establish lateness on a shared route.
      const pickup = stage === 'TO_RESTAURANT';
      const limit = etaConfig.pickupTravelSeconds + etaConfig.collectionSeconds;
      const late =
        pickup && seconds !== null && !eta.shared_delivery
          ? seconds >= limit
          : null;
      if (
        location.gps === 'OFFLINE' &&
        location.receipt_age_seconds !== null &&
        location.receipt_age_seconds >= locationFreshSeconds
      )
        return result(
          'RIDER_OFFLINE',
          late,
          locationFreshSeconds,
          location.receipt_age_seconds,
        );
      if (location.movement === 'STALLED_FALLBACK')
        return result(
          'MOVEMENT_STALLED',
          late,
          movementConfig.stalledAfterSeconds,
          location.stall_seconds,
        );
      if (eta.shared_delivery && seconds !== null && seconds >= limit)
        return result('UNKNOWN', null);
      if (pickup && (late || location.gps === 'FRESH'))
        return timed(limit, 'PICKUP_DELAY');
      return result('UNKNOWN', null);
    }
  }
}
