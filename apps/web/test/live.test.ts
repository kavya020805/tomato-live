import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../src/api/http.ts';
import type { DemoSession, Eta, Order } from '../src/api/types.ts';
import { Demo } from '../src/live/Demo.ts';
import {
  applyEvent,
  arrived,
  mergeOrder,
  metersBetween,
  nextStep,
  stepTowards,
  type RiderState,
} from '../src/live/model.ts';
import { load, save, type Saved, type Store } from '../src/live/storage.ts';
import { errorText, etaText, evidenceText } from '../src/live/text.ts';
import { modeOf } from '../src/mode.ts';

const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second));
const order = (change: Partial<Order> = {}): Order => ({
  id: 'order-1',
  status: 'PLACED',
  payment_status: 'PENDING',
  total: 34900,
  currency: 'INR',
  items: [],
  restaurant_id: 'r',
  created_at: at(0).toISOString(),
  updated_at: at(0).toISOString(),
  refund_required: false,
  ...change,
});
const eta: Eta = {
  stage: 'TO_CUSTOMER',
  method: 'GEOGRAPHIC_ESTIMATE',
  confidence: 'MEDIUM',
  reason: null,
  remaining_seconds: 300,
  lower_seconds: 180,
  upper_seconds: 420,
  estimated_arrival_at: null,
  updated_at: at(0).toISOString(),
};
const place = { lat: 23, lng: 72 };
const position = { ...place, received_at: at(1).toISOString() };
const live = (change: Partial<Order> = {}) =>
  mergeOrder(undefined, order(change), 1);
const event = (name: string, data: object) => ({
  event: name,
  data: { order_id: 'order-1', ...data },
});

describe('live orders', () => {
  it('never move backwards, whichever answer comes first', () => {
    const paid = live({ status: 'ACCEPTED', payment_status: 'SUCCEEDED' });
    const stale = mergeOrder(paid, order(), 1);
    expect(stale.order).toMatchObject({
      status: 'ACCEPTED',
      payment_status: 'SUCCEEDED',
    });
    const late = event('status', {
      status: 'PLACED',
      occurred_at: at(0).toISOString(),
    });
    expect(applyEvent(paid, late).order.status).toBe('ACCEPTED');
  });

  it('list a repeated event once and in order', () => {
    let state = live();
    for (const status of ['READY', 'ACCEPTED', 'READY'])
      state = applyEvent(
        state,
        event('status', { status, occurred_at: at(5).toISOString() }),
      );
    expect(state.history.map((entry) => entry.status)).toEqual([
      'PLACED',
      'ACCEPTED',
      'READY',
    ]);
  });

  it('ignore the events of another order', () => {
    const state = live();
    const other = event('payment', { payment_status: 'SUCCEEDED' });
    other.data.order_id = 'order-2';
    expect(applyEvent(state, other)).toBe(state);
  });

  it.each(['completed', 'cancelled'])(
    'forget the rider position once they are %s',
    (name) => {
      let state = applyEvent(
        live({ status: 'PICKED_UP' }),
        event('location', { location: position, location_fresh: true }),
      );
      expect(state.location).toEqual(position);
      state = applyEvent(
        state,
        event(name, {
          status: name === 'completed' ? 'DELIVERED' : 'CANCELLED',
          occurred_at: at(9).toISOString(),
        }),
      );
      expect(state.location).toBeNull();
      state = applyEvent(
        state,
        event('location', { location: position, location_fresh: true }),
      );
      expect(state.location).toBeNull();
    },
  );

  it('show a stale position as missing', () => {
    const state = applyEvent(
      live({ status: 'PICKED_UP' }),
      event('location', { location: null, location_fresh: false }),
    );
    expect(state).toMatchObject({ location: null, locationFresh: false });
  });
});

describe('the guide', () => {
  const places = { restaurant: place, customer: { lat: 23.01, lng: 72 } };
  const rider: RiderState = {
    online: false,
    receipt: null,
    heading: null,
    offers: [],
    route: null,
    accepted: [],
  };
  const step = (change: Partial<Order>, more: Partial<RiderState> = {}) =>
    nextStep(live(change), { ...rider, ...more }, places);

  it('follows only from confirmed state', () => {
    expect(nextStep(undefined, rider, places)).toBe('order');
    expect(step({})).toBe('pay');
    expect(step({ payment_status: 'SUCCEEDED' })).toBe('accept');
    expect(step({ status: 'ACCEPTED' })).toBe('ready');
    const ready = { status: 'READY' } as const;
    expect(step(ready)).toBe('online');
    expect(step(ready, { online: true })).toBe('offer');
    const offers = [{ offer_id: 'f', order_id: 'order-1' }];
    expect(step(ready, { online: true, offers })).toBe('take');
    const accepted = ['order-1'];
    expect(step(ready, { accepted })).toBe('approach');
    const receipt = { ...position, online: true };
    expect(step(ready, { accepted, receipt })).toBe('collect');
    expect(step({ status: 'PICKED_UP' }, { receipt })).toBe('ride');
    expect(
      step(
        { status: 'PICKED_UP' },
        { receipt: { ...receipt, ...places.customer } },
      ),
    ).toBe('deliver');
    expect(step({ status: 'DELIVERED' })).toBeNull();
    expect(step({ status: 'CANCELLED' })).toBeNull();
  });

  it('moves the synthetic rider at a speed the server accepts', () => {
    let here = places.restaurant;
    let steps = 0;
    while (!arrived({ ...position, ...here, online: true }, places.customer)) {
      const next = stepTowards(here, places.customer, 60);
      expect(metersBetween(here, next)).toBeLessThanOrEqual(60.5);
      here = next;
      steps += 1;
    }
    expect(steps).toBeLessThan(20);
    expect(stepTowards(here, places.customer, 60)).toEqual(places.customer);
  });
});

describe('what people read', () => {
  it('gives an estimate as a range, or the reason there is none', () => {
    expect(etaText(eta)).toMatchObject({ value: '5 min', range: '3 to 7 min' });
    expect(
      etaText({
        ...eta,
        method: 'UNAVAILABLE',
        reason: 'RIDER_OFFLINE',
        remaining_seconds: null,
      }),
    ).toMatchObject({ value: null, note: expect.stringContaining('too old') });
    expect(etaText({ ...eta, stage: 'DELIVERED' }).value).toBeNull();
  });

  it('names the pause of a rate limit and a lost connection', () => {
    const limited = new ApiError(429, 'RATE_LIMITED', '', { retryAfter: 7 });
    expect(errorText(limited).detail).toContain('7 seconds');
    expect(errorText(new ApiError(0, 'NETWORK', '')).title).toContain(
      'cannot be reached',
    );
    expect(
      errorText(new ApiError(409, 'OFFER_UNAVAILABLE', '')).title,
    ).toContain('expired');
  });

  it('names the evidence behind an answer and never an internal tool', () => {
    expect(evidenceText(['get_order_status', 'get_delivery_eta'])).toBe(
      'Checked order status, arrival estimate',
    );
    const registry = readFileSync(
      new URL('../../api/src/support/tools.ts', import.meta.url),
      'utf8',
    );
    const tools = registry.match(/(?<=')(get|classify)_\w+(?=')/g)!;
    expect(new Set(tools).size).toBe(6);
    for (const name of tools)
      expect(evidenceText([name])).not.toContain('order record');
    expect(evidenceText(['get_something_new'])).toBe('Checked order record');
  });

  it('knows the address of each mode', () => {
    expect(
      ['/', '/demo', '/demo/', '/operations', '/else'].map(modeOf),
    ).toEqual(['simulation', 'demo', 'demo', 'operations', 'simulation']);
  });
});

const memory = (): Store & { value: string | null } => ({
  value: null,
  getItem() {
    return this.value;
  },
  setItem(_, value) {
    this.value = value;
  },
  removeItem() {
    this.value = null;
  },
});

const session = (name: string, minutes = 30): DemoSession => {
  const actor = (role: string) => ({
    id: `${name}-${role}`,
    token: `${name}-${role}-token`,
    location: place,
  });
  return {
    session_id: name,
    expires_at: new Date(Date.now() + minutes * 60_000).toISOString(),
    max_orders: 4,
    customer: actor('customer'),
    restaurant: actor('restaurant'),
    rider: { ...actor('rider'), capacity: 2 },
  };
};
const saved = (name: string, minutes?: number): Saved => ({
  session: session(name, minutes),
  orders: ['order-1'],
  current: 'order-1',
  accepted: [],
  position: null,
  online: false,
  checkout: null,
});

describe('the saved session', () => {
  it('returns until it expires, and nothing damaged', () => {
    const store = memory();
    save(store, saved('a'));
    expect(load(store)?.session.session_id).toBe('a');
    save(store, saved('a', -1));
    expect(load(store)).toBeNull();
    expect(store.value).toBeNull();
    store.value = '{"session":{}}';
    expect(load(store)).toBeNull();
  });
});

describe('a demonstration', () => {
  const status = {
    enabled: true,
    session_seconds: 1800,
    max_orders: 4,
    features: { batching: false, surge: false, support_ai: false },
    support_ai_questions: 0,
  };
  type Reply = { status?: number; body: unknown };
  let replies: Record<string, () => Reply | Promise<Reply>>;
  let calls: string[];

  beforeEach(() => {
    calls = [];
    replies = {
      'GET /api/demo': () => ({ body: status }),
      'GET /api/orders/order-1': () => ({ body: order() }),
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit = {}) => {
        const name = `${init.method ?? 'GET'} ${url}`;
        calls.push(name);
        if (url.endsWith('/track'))
          return new Promise<Response>((_, reject) =>
            init.signal!.addEventListener('abort', () =>
              reject(new Error('aborted')),
            ),
          );
        if (url.endsWith('/offers'))
          return new Response(JSON.stringify({ offers: [] }));
        if (url.endsWith('/route'))
          return new Response(JSON.stringify({ order_ids: [], stops: [] }));
        const { status: code = 200, body } = await replies[name]!();
        return new Response(JSON.stringify(body), { status: code });
      }),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('writes nothing before someone starts it', async () => {
    const demo = new Demo(memory());
    await demo.open();
    expect(demo.getSnapshot().phase).toBe('idle');
    expect(calls).toEqual(['GET /api/demo']);
  });

  it('says when the server has it switched off', async () => {
    replies['GET /api/demo'] = () => ({ body: { ...status, enabled: false } });
    const demo = new Demo(memory());
    await demo.open();
    expect(demo.getSnapshot().phase).toBe('disabled');
  });

  it('continues after a reload from what the server says', async () => {
    const store = memory();
    save(store, saved('a'));
    replies['GET /api/orders/order-1'] = () => ({
      body: order({ status: 'ACCEPTED', payment_status: 'SUCCEEDED' }),
    });
    const demo = new Demo(store);
    await demo.open();
    expect(demo.getSnapshot().phase).toBe('active');
    expect(demo.step).toBe('ready');
    demo.suspend();
  });

  it('forgets everything once its token is refused', async () => {
    const store = memory();
    save(store, saved('a'));
    replies['GET /api/orders/order-1'] = () => ({
      status: 401,
      body: { error: { code: 'UNAUTHENTICATED', message: '' } },
    });
    const demo = new Demo(store);
    await demo.open();
    expect(demo.getSnapshot()).toMatchObject({
      phase: 'ended',
      session: null,
      orders: [],
    });
    expect(store.value).toBeNull();
  });

  it('keeps a late answer out of the next session', async () => {
    const store = memory();
    save(store, saved('a'));
    const demo = new Demo(store);
    await demo.open();
    let answer!: (reply: Reply) => void;
    replies['POST /api/orders/order-1/status'] = () =>
      new Promise((resolve) => (answer = resolve));
    replies['POST /api/demo/sessions'] = () => ({ body: session('b') });
    const pending = demo.setStatus('restaurant', 'ACCEPTED');
    await demo.start();
    answer({ body: order({ status: 'ACCEPTED' }) });
    await pending;
    expect(demo.getSnapshot()).toMatchObject({
      session: { session_id: 'b' },
      orders: [],
      currentId: null,
      problem: null,
    });
    demo.suspend();
  });

  it('sends each action once and stops autoplay on a problem', async () => {
    const store = memory();
    save(store, saved('a'));
    replies['POST /api/demo/orders/order-1/payment'] = () => ({
      status: 409,
      body: { error: { code: 'NO', message: 'Refused.' } },
    });
    const demo = new Demo(store);
    await demo.open();
    demo.setAutoplay(true);
    await Promise.all([demo.pay(), demo.pay()]);
    expect(calls.filter((name) => name.endsWith('/payment'))).toHaveLength(1);
    expect(demo.getSnapshot()).toMatchObject({
      autoplay: false,
      problem: { action: 'pay', error: { status: 409 } },
    });
    demo.suspend();
  });

  it('repeats a lost checkout with the same key', async () => {
    const store = memory();
    replies['POST /api/demo/sessions'] = () => ({ body: session('a') });
    replies['POST /api/orders'] = () => ({
      status: 500,
      body: { error: { code: 'INTERNAL', message: '' } },
    });
    const demo = new Demo(store);
    await demo.open();
    await demo.start();
    await demo.placeOrder();
    const key = (JSON.parse(store.value!) as Saved).checkout?.key;
    expect(key).toBeTruthy();
    replies['POST /api/orders'] = () => ({ body: order() });
    await demo.placeOrder();
    const keys = vi
      .mocked(fetch)
      .mock.calls.filter(([url]) => url === '/api/orders')
      .map(
        ([, init]) =>
          (init!.headers as Record<string, string>)['idempotency-key'],
      );
    expect(keys).toEqual([key, key]);
    expect((JSON.parse(store.value!) as Saved).checkout).toBeNull();
    demo.suspend();
  });

  it('opens one stream per order and none after leaving', async () => {
    const store = memory();
    save(store, saved('a'));
    const demo = new Demo(store);
    await demo.open();
    const streams = () =>
      calls.filter((name) => name.endsWith('/track')).length;
    expect(streams()).toBe(1);
    const signal = vi
      .mocked(fetch)
      .mock.calls.find(([url]) => String(url).endsWith('/track'))![1]!.signal!;
    demo.suspend();
    expect(signal.aborted).toBe(true);
    demo.resume();
    expect(streams()).toBe(2);
    demo.suspend();
  });
});
