import type { LifecycleEvent, TrackingState } from './state.ts';
import type { DeliveryEta } from '../eta/estimate.ts';

const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const offer = `(?:0|${uuid})`;
const gps = '(?:0|-?[0-9]{1,19})';
const payment = '(?:PENDING|SUCCEEDED|FAILED)';
const cursorPattern = new RegExp(
  String.raw`^v1\.(${uuid})\.([1-9][0-9]{0,9})\.(?:status|payment\.${payment}|assignment\.${offer}|location\.${offer}\.${gps}|snapshot\.${payment}\.${offer}\.${gps})$`,
);
export const maxCursorLength = 160;

export function parseCursor(value: string) {
  const match = value.length <= maxCursorLength && cursorPattern.exec(value);
  if (!match || match[0] !== value || Number(match[2]) > 2_147_483_647)
    return null;
  return { orderId: match[1], sequence: Number(match[2]) };
}

function event(name: string, data: object, id?: string) {
  return `${id ? `id: ${id}\n` : ''}event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
}

export const streamClosed = (reason: string) =>
  event('stream_closed', { reason });

export function lifecycleFrame(
  orderId: string,
  entry: LifecycleEvent,
  eta?: DeliveryEta,
) {
  const name =
    entry.status === 'DELIVERED'
      ? 'completed'
      : entry.status === 'CANCELLED'
        ? 'cancelled'
        : 'status';
  return event(
    name,
    {
      order_id: orderId,
      ...entry,
      ...(name !== 'status' && eta ? { eta } : {}),
    },
    `v1.${orderId}.${entry.sequence}.status`,
  );
}

function locationFields(state: TrackingState) {
  return { location: state.location, location_fresh: state.location !== null };
}

export function snapshotFrame(
  orderId: string,
  state: TrackingState,
  eta: DeliveryEta,
) {
  return event(
    'snapshot',
    {
      order_id: orderId,
      status: state.status,
      sequence: state.version,
      payment_status: state.payment_status,
      rider_id: state.rider_id,
      ...locationFields(state),
      eta,
      server_time: state.server_time,
    },
    `v1.${orderId}.${state.version}.snapshot.${state.payment_status}.${state.offer_id ?? 0}.${state.location_revision ?? 0}`,
  );
}

// ETA is replaceable state. Leaving out the ID preserves the last durable
// lifecycle cursor even when an estimate changes between GPS observations.
export function etaFrame(orderId: string, eta: DeliveryEta) {
  return event('eta', { order_id: orderId, eta });
}

export function* changeFrames(
  orderId: string,
  previous: TrackingState,
  state: TrackingState,
) {
  const prefix = `v1.${orderId}.${state.version}`;
  if (previous.payment_status !== state.payment_status)
    yield event(
      'payment',
      { order_id: orderId, payment_status: state.payment_status },
      `${prefix}.payment.${state.payment_status}`,
    );
  if (
    previous.offer_id !== state.offer_id ||
    previous.rider_id !== state.rider_id
  )
    yield event(
      'assignment',
      { order_id: orderId, rider_id: state.rider_id },
      `${prefix}.assignment.${state.offer_id ?? 0}`,
    );
  if (
    previous.location_revision !== state.location_revision ||
    (previous.offer_id !== state.offer_id && state.location !== null)
  )
    yield event(
      'location',
      { order_id: orderId, ...locationFields(state) },
      `${prefix}.location.${state.offer_id ?? 0}.${state.location_revision ?? 0}`,
    );
}
