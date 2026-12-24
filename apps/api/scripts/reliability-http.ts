import { randomUUID } from 'node:crypto';
import { sign } from '../test/support/payment.ts';
import { urls, type Actor } from './bench-stack.ts';

export interface Offer {
  offer_id: string;
  order_id: string;
}
export const operations = {
  success: 0,
  expectedConflicts: 0,
  intendedRejections: 0,
  unexpectedHttp: 0,
  transportFailures: 0,
};
let round = 0;
export async function request<T>(
  path: string,
  actor?: Actor,
  payload?: unknown,
  options: {
    headers?: Record<string, string>;
    get?: boolean;
    conflict?: string;
    reject?: string;
    api?: number;
  } = {},
): Promise<T> {
  const body = payload === undefined ? undefined : JSON.stringify(payload);
  const res = await fetch(urls[options.api ?? round++ % urls.length] + path, {
    method: options.get ? 'GET' : 'POST',
    signal: AbortSignal.timeout(10000),
    redirect: 'error',
    headers: {
      ...(actor ? { authorization: 'Bearer ' + actor.token } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...options.headers,
    },
    ...(body ? { body } : {}),
  }).catch((err: unknown) => {
    operations.transportFailures++;
    throw err;
  });
  const result = await res.json();
  if (
    options.conflict &&
    res.status === 409 &&
    result.error?.code === options.conflict
  )
    operations.expectedConflicts++;
  else if (
    options.reject &&
    res.status === 409 &&
    result.error?.code === options.reject
  )
    operations.intendedRejections++;
  else if (!options.conflict && !options.reject && res.ok) operations.success++;
  else {
    operations.unexpectedHttp++;
    throw new Error('Unexpected HTTP outcome');
  }
  return result;
}
export const near = { lat: 23.02, lng: 72.57 };
export function provision(
  riders: number,
  restaurants: number,
  customers: number,
  center = near,
) {
  return request<Record<'riders' | 'restaurants' | 'customers', Actor[]>>(
    '/api/eval/actors',
    undefined,
    { riders, restaurants, customers, rider_capacity: 2, near: center },
  );
}
export const riderPath = (r: Actor) => '/api/riders/' + r.id;
export const poll = (r: Actor) =>
  request<{ offers: Offer[] }>(riderPath(r) + '/offers', r, undefined, {
    get: true,
  });
export const transition = (
  id: string,
  actor: Actor,
  status: string,
  options: { api?: number; reject?: string } = {},
) =>
  request<{ status: string }>(
    '/api/orders/' + id + '/status',
    actor,
    {
      status,
      ...(status === 'CANCELLED' ? { reason: 'Test cancellation' } : {}),
    },
    options,
  );

export async function checkout(
  buyer: Actor,
  store: Actor,
  replay = false,
  delivery_location?: { lat: number; lng: number },
) {
  const key = randomUUID();
  const create = () =>
    request<{ id: string }>(
      '/api/orders',
      buyer,
      { restaurant_id: store.id, total: 100, delivery_location },
      { headers: { 'idempotency-key': key } },
    );
  const [first, again] = await Promise.all([
    create(),
    replay ? create() : undefined,
  ]);
  if (again && first.id !== again.id) throw new Error('Split checkout');
  const event = {
    id: randomUUID(),
    type: 'payment.succeeded',
    data: { order_id: first.id, amount: 100 },
  };
  const pay = (retry: boolean) =>
    request('/api/payments/webhook', undefined, event, {
      headers: { 'x-signature': sign(Buffer.from(JSON.stringify(event))) },
      ...(retry ? { conflict: 'PAYMENT_EVENT_REPLAYED' } : {}),
    });
  await pay(false);
  if (replay) await pay(true);
  return first.id;
}
