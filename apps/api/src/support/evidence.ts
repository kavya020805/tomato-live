import { effectiveRiderSpeed, estimateDelivery } from '../eta/estimate.ts';
import { trackingEtaInput, type supportQuery } from '../tracking/state.ts';

type Row = Awaited<
  ReturnType<ReturnType<typeof supportQuery>['execute']>
>['rows'][number];

export function elapsed(now: string, start?: string | null) {
  const ms = start ? Date.parse(now) - Date.parse(start) : NaN;
  return Number.isFinite(ms) && ms >= 0 ? Math.floor(ms / 1000) : null;
}

// Project before crossing the tool boundary. No identity, raw reasons or coordinates.
export function evidence(row: Row) {
  if (!row.state) throw new Error('Missing scoped state');
  const input = trackingEtaInput(row.state);
  const eta = estimateDelivery(input);
  // A shared rider must not reveal other work through an ETA diagnostic.
  if (eta.reason === 'MULTIPLE_ASSIGNMENTS') eta.reason = null;
  const speed = effectiveRiderSpeed(input);
  const active = !!input.assignedAt;
  return Object.freeze({
    order: Object.freeze({
      order_id: row.id,
      status: input.status,
      payment: input.payment,
      refund_required: row.refund_required,
      as_of: input.now,
    }),
    timeline: Object.freeze({
      created: input.createdAt,
      paid: input.paidAt,
      assigned: input.assignedAt,
      events: Object.freeze(
        row.state.history.map((event) => Object.freeze({ ...event })),
      ),
    }),
    dispatch: Object.freeze({ ...row.dispatch, active }),
    location: Object.freeze({
      gps: input.gps,
      receipt_age_seconds: elapsed(input.now, row.receipt?.toISOString()),
      // Durations leave this boundary as whole seconds, like every other one.
      // The operations response accepts nothing else.
      stall_seconds: Math.floor(speed.stallSeconds),
      movement: active ? speed.source : null,
    }),
    eta: Object.freeze(eta),
  });
}
export type Evidence = ReturnType<typeof evidence>;

// Only a current, ordered estimate can support a numerical arrival claim.
export function arrivalRange(eta: Evidence['eta']) {
  const {
    lower_seconds: lower,
    remaining_seconds: point,
    upper_seconds: upper,
  } = eta;
  if (
    eta.method !== 'GEOGRAPHIC_ESTIMATE' ||
    lower === null ||
    point === null ||
    upper === null ||
    ![lower, point, upper].every(Number.isSafeInteger) ||
    lower < 0 ||
    lower > point ||
    point > upper ||
    upper === 0
  )
    return null;
  return { low: Math.floor(lower / 60), high: Math.ceil(upper / 60) };
}
