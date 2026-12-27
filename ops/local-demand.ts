import { randomUUID } from 'node:crypto';
import { sendLocalPayment } from '../apps/api/scripts/payment.ts';

type Actor = { id: string; token: string };

/** Three places in Ahmedabad with a different number of waiting orders. */
const places = [
  { near: { lat: 23.038, lng: 72.512 }, orders: 5 },
  { near: { lat: 23.012, lng: 72.562 }, orders: 2 },
  { near: { lat: 23.058, lng: 72.588 }, orders: 1 },
];

/**
 * Creates waiting orders through the public API of the local stack, in the way
 * an evaluator would. No rider is online there, so the demand stays visible.
 */
export async function createDemand(
  base: string,
  webhookSecret: string,
): Promise<number> {
  async function post<T>(path: string, body: object, headers = {}): Promise<T> {
    const response = await fetch(new URL(path, base), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`${path} answered ${response.status}`);
    return (await response.json()) as T;
  }
  const bearer = ({ token }: Actor) => ({ authorization: `Bearer ${token}` });
  const created = await Promise.all(
    places.map(async ({ near, orders }) => {
      const { restaurants, customers } = await post<{
        restaurants: Actor[];
        customers: Actor[];
      }>('/api/eval/actors', {
        near,
        riders: 0,
        restaurants: 1,
        customers: orders,
        rider_capacity: 1,
      });
      const restaurant = restaurants[0]!;
      for (const customer of customers) {
        const { id, total } = await post<{ id: string; total: number }>(
          '/api/orders',
          {
            restaurant_id: restaurant.id,
            items: [{ name: 'Masala dosa', quantity: 1, unit_price: 12_000 }],
          },
          { ...bearer(customer), 'idempotency-key': randomUUID() },
        );
        const paid = await sendLocalPayment(base, id, total, webhookSecret);
        if (paid !== 200) throw new Error(`The webhook answered ${paid}`);
        for (const status of ['ACCEPTED', 'READY'])
          await post(
            `/api/orders/${id}/status`,
            { status },
            bearer(restaurant),
          );
      }
      return orders;
    }),
  );
  return created.reduce((sum, count) => sum + count, 0);
}
