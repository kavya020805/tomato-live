import { request } from './http.ts';
import type {
  Delays,
  DemoSession,
  DemoStatus,
  Item,
  Offer,
  Order,
  OrderStatus,
  Point,
  Pressure,
  Receipt,
  RiderRoute,
  Role,
  SupportAnswer,
} from './types.ts';

type Signal = AbortSignal | undefined;
const post = 'POST' as const;

export const readDemo = (signal?: Signal) =>
  request<DemoStatus>('/api/demo', { signal });

export const startDemo = (signal?: Signal) =>
  request<DemoSession>('/api/demo/sessions', { method: post, signal });

export const endDemo = (token: string) =>
  request<{ ended: true }>('/api/demo/end', { method: post, token });

/** The key identifies one checkout, so repeating the call is always safe. */
export const createOrder = (
  token: string,
  key: string,
  body: { restaurant_id: string; items: Item[] },
  signal?: Signal,
) =>
  request<Order>('/api/orders', {
    method: post,
    token,
    body,
    headers: { 'idempotency-key': key },
    repeatable: true,
    signal,
  });

export const payDemoOrder = (token: string, order: string, signal?: Signal) =>
  request<{ payment_status: 'SUCCEEDED' }>(
    `/api/demo/orders/${order}/payment`,
    { method: post, token, repeatable: true, signal },
  );

export const readOrder = (token: string, order: string, signal?: Signal) =>
  request<Order>(`/api/orders/${order}`, { token, signal });

/** Not repeated automatically: a second try would meet its own success. */
export const changeStatus = (
  token: string,
  order: string,
  body: { status: OrderStatus; reason?: string },
  signal?: Signal,
) =>
  request<Order>(`/api/orders/${order}/status`, {
    method: post,
    token,
    body,
    signal,
  });

export const sendLocation = (
  token: string,
  rider: string,
  { lat, lng }: Point,
  signal?: Signal,
) =>
  request<Receipt>(`/api/riders/${rider}/location`, {
    method: post,
    token,
    body: { lat, lng },
    signal,
  });

export const readOffers = (token: string, rider: string, signal?: Signal) =>
  request<{ offers: Offer[] }>(`/api/riders/${rider}/offers`, {
    token,
    signal,
  });

export const acceptOffer = (
  token: string,
  rider: string,
  offer: string,
  signal?: Signal,
) =>
  request<Offer & { status: 'ACCEPTED' }>(
    `/api/riders/${rider}/offers/${offer}/accept`,
    { method: post, token, body: {}, repeatable: true, signal },
  );

export const readRoute = (token: string, rider: string, signal?: Signal) =>
  request<RiderRoute>(`/api/riders/${rider}/route`, { token, signal });

export const askSupport = (
  token: string,
  body: { order_id: string; question: string },
  signal?: Signal,
) =>
  request<SupportAnswer>('/api/support/ask', {
    method: post,
    token,
    body,
    signal,
  });

export const readDemoOperations = (token: string, signal?: Signal) =>
  request<{ pressure: Pressure; delays: Delays }>('/api/demo/operations', {
    token,
    signal,
  });

export const signIn = (login: string, password: string, signal?: Signal) =>
  request<{ access_token: string; actor: { id: string; role: Role } }>(
    '/api/auth/login',
    { method: post, body: { login, password }, signal },
  );

/** Every page of zones, up to a bound that keeps one refresh small. */
export async function readSurge(token: string, signal?: Signal) {
  let after = '';
  let page: Pressure | null = null;
  for (let i = 0; i < 4; i += 1) {
    const next = await request<Pressure>(
      `/api/admin/surge?limit=50${after ? `&after=${encodeURIComponent(after)}` : ''}`,
      { token, signal },
    );
    page = page ? { ...next, zones: [...page.zones, ...next.zones] } : next;
    if (!next.next_after) break;
    after = next.next_after;
  }
  return page!;
}

export const readDelays = (token: string, after = '', signal?: Signal) =>
  request<Delays>(
    `/api/admin/delays?scope=active&limit=50${after ? `&after=${after}` : ''}`,
    { token, signal },
  );

/** Two probes that answer what they name and nothing more. */
export const readHealth = (signal?: Signal) =>
  request<{ status: string }>('/health', { signal });
export const readReady = (signal?: Signal) =>
  request<{ status: string }>('/ready', { signal });
