import * as api from '../api/endpoints.ts';
import { ApiError } from '../api/http.ts';
import { follow } from '../api/sse.ts';
import type {
  DemoSession,
  DemoStatus,
  Item,
  Order,
  SupportAnswer,
} from '../api/types.ts';
import {
  applyEvent,
  arrived,
  finished,
  mergeOrder,
  metersBetween,
  nextStep,
  stepTowards,
  type LiveOrder,
  type RiderState,
  type Step,
} from './model.ts';
import { clear, load, save, tabStorage, type Store } from './storage.ts';

/** Riders report every five seconds, here at about 43 km/h. */
const pingMs = 5000;
const metersPerPing = 60;
const offerPollMs = 2500;

export const menu: Item[] = [
  { name: 'Paneer thali', quantity: 1, unit_price: 24900 },
  { name: 'Masala chaas', quantity: 2, unit_price: 5000 },
];

export type Problem = { action: string; error: ApiError; at: number };
export type Question = {
  id: number;
  question: string;
  answer: SupportAnswer | null;
};
export type Evidence = { id: number; at: number; text: string; source: string };

export type DemoSnapshot = {
  phase: 'checking' | 'unreachable' | 'disabled' | 'idle' | 'active' | 'ended';
  status: DemoStatus | null;
  session: DemoSession | null;
  orders: readonly LiveOrder[];
  currentId: string | null;
  rider: RiderState;
  /** Names of the actions that wait for the server right now. */
  busy: ReadonlySet<string>;
  problem: Problem | null;
  autoplay: boolean;
  evidence: readonly Evidence[];
  questions: readonly Question[];
  /** Free rider slots after the last delivery, as the server counted them. */
  released: { free: number; capacity: number } | null;
};

const idleRider: RiderState = {
  online: false,
  receipt: null,
  heading: null,
  offers: [],
  route: null,
  accepted: [],
};
const empty: DemoSnapshot = {
  phase: 'checking',
  status: null,
  session: null,
  orders: [],
  currentId: null,
  rider: idleRider,
  busy: new Set(),
  problem: null,
  autoplay: false,
  evidence: [],
  questions: [],
  released: null,
};

const problemFrom = (error: unknown) =>
  error instanceof ApiError
    ? error
    : new ApiError(0, 'UNEXPECTED', 'Something in this page went wrong.');

/**
 * One guided demonstration. It only calls the public API with the tokens of its
 * own three actors, and shows a step as done once the server confirmed it.
 */
export class Demo {
  readonly #store: Store;
  readonly #listeners = new Set<() => void>();
  #snapshot: DemoSnapshot = empty;
  /** Replaced with the session, so a late answer cannot reach the next one. */
  #scope = new AbortController();
  #tracking: AbortController | null = null;
  #ping: ReturnType<typeof setTimeout> | null = null;
  #poll: ReturnType<typeof setTimeout> | null = null;
  #checkout: { key: string; items: Item[] } | null = null;
  #position: { lat: number; lng: number } | null = null;
  #nextId = 1;

  constructor(store: Store = tabStorage()) {
    this.#store = store;
  }

  readonly subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };
  readonly getSnapshot = () => this.#snapshot;

  #set(change: Partial<DemoSnapshot>): void {
    this.#snapshot = { ...this.#snapshot, ...change };
    this.#save();
    for (const listener of this.#listeners) listener();
    this.#continue();
  }

  #save(): void {
    const { session, orders, currentId, rider } = this.#snapshot;
    if (!session) return;
    save(this.#store, {
      session,
      orders: orders.map(({ order }) => order.id),
      current: currentId,
      accepted: rider.accepted,
      position: this.#position,
      online: rider.online,
      checkout: this.#checkout,
    });
  }

  get #current(): LiveOrder | undefined {
    const { orders, currentId } = this.#snapshot;
    return orders.find(({ order }) => order.id === currentId);
  }

  get step(): Step | null {
    const { session, rider } = this.#snapshot;
    if (!session) return null;
    return nextStep(this.#current, rider, {
      restaurant: session.restaurant.location,
      customer: session.customer.location,
    });
  }

  /** Reads what the server offers and continues an unfinished session. */
  async open(): Promise<void> {
    const { signal } = this.#scope;
    this.#set({ phase: 'checking', problem: null });
    try {
      const status = await api.readDemo(signal);
      if (!status.enabled) return this.#set({ phase: 'disabled', status });
      const saved = load(this.#store);
      if (!saved) return this.#set({ phase: 'idle', status });
      this.#checkout = saved.checkout;
      this.#position = saved.position;
      // Everything about the orders is read again. Only identities were kept.
      const orders = await Promise.all(
        saved.orders.map((id) =>
          api.readOrder(saved.session.customer.token, id, signal),
        ),
      );
      const list = orders.map((order, i) =>
        mergeOrder(undefined, order, i + 1),
      );
      this.#set({
        phase: 'active',
        status,
        session: saved.session,
        orders: list,
        currentId: saved.current,
        rider: {
          ...idleRider,
          accepted: saved.accepted.filter((id) =>
            list.some(
              ({ order }) => order.id === id && !finished(order.status),
            ),
          ),
        },
      });
      this.#track();
      if (saved.online && this.#working) {
        await this.#sendPosition();
        this.#goOnline();
      }
      await this.#refreshRider();
    } catch (error) {
      if (signal.aborted) return;
      const failure = problemFrom(error);
      if (failure.status === 401 || failure.status === 403) return this.#over();
      this.#set({ phase: 'unreachable' });
      this.#fail('open', failure);
    }
  }

  async start(): Promise<void> {
    await this.#act('start', async (signal) => {
      const session = await api.startDemo(signal);
      this.#scope.abort();
      this.#scope = new AbortController();
      this.#position = { ...session.rider.location };
      this.#checkout = null;
      this.#set({
        ...empty,
        phase: 'active',
        status: this.#snapshot.status,
        session,
      });
      this.#note(
        'Created one customer, one restaurant and one rider that only meet each other',
        'POST /api/demo/sessions',
      );
    });
  }

  /** Ends the session on the server too, which frees its rider at once. */
  async end(): Promise<void> {
    const { session } = this.#snapshot;
    if (!session) return;
    await this.#act('end', async () => {
      try {
        await api.endDemo(session.customer.token);
      } catch (error) {
        // A session that is already over needs no ending.
        const { status } = problemFrom(error);
        if (status !== 401 && status !== 403) throw error;
      }
      this.#reset('idle');
    });
  }

  #over(): void {
    this.#reset('ended');
  }

  #reset(phase: 'idle' | 'ended'): void {
    this.#scope.abort();
    this.#scope = new AbortController();
    this.#stopTimers();
    this.#tracking?.abort();
    this.#tracking = null;
    this.#checkout = null;
    this.#position = null;
    clear(this.#store);
    this.#set({ ...empty, phase, status: this.#snapshot.status });
  }

  /** Runs one action at a time per name and turns every failure into words. */
  async #act(
    name: string,
    work: (signal: AbortSignal) => Promise<void>,
  ): Promise<boolean> {
    if (this.#snapshot.busy.has(name)) return false;
    const { signal } = this.#scope;
    this.#set({
      busy: new Set([...this.#snapshot.busy, name]),
      problem: null,
    });
    try {
      await work(signal);
      return true;
    } catch (error) {
      if (!signal.aborted) this.#fail(name, problemFrom(error));
      return false;
    } finally {
      const busy = new Set(this.#snapshot.busy);
      busy.delete(name);
      this.#set({ busy });
    }
  }

  #fail(action: string, error: ApiError): void {
    if (error.status === 401 && this.#snapshot.session) return this.#over();
    // Autoplay never pushes on after a problem. A person decides.
    this.#set({ problem: { action, error, at: Date.now() }, autoplay: false });
  }

  dismissProblem = (): void => this.#set({ problem: null });

  #note(text: string, source: string): void {
    this.#set({
      evidence: [
        ...this.#snapshot.evidence,
        { id: this.#nextId++, at: Date.now(), text, source },
      ],
    });
  }

  #put(order: Order): void {
    const { orders } = this.#snapshot;
    const at = orders.findIndex((entry) => entry.order.id === order.id);
    const merged = mergeOrder(
      orders[at],
      order,
      at < 0 ? orders.length + 1 : orders[at]!.number,
    );
    this.#set({
      orders:
        at < 0
          ? [...orders, merged]
          : orders.map((entry, i) => (i === at ? merged : entry)),
    });
  }

  async placeOrder(): Promise<void> {
    const { session } = this.#snapshot;
    if (!session) return;
    await this.#act('order', async (signal) => {
      // Kept until the result is known, so a lost response is no second order.
      this.#checkout ??= { key: crypto.randomUUID(), items: menu };
      this.#save();
      const { key, items } = this.#checkout;
      const order = await api.createOrder(
        session.customer.token,
        key,
        { restaurant_id: session.restaurant.id, items },
        signal,
      );
      this.#checkout = null;
      this.#put(order);
      this.#set({ currentId: order.id, released: null, questions: [] });
      this.#track();
      this.#note(
        `Placed order ${order.id.slice(0, 8)} with an idempotency key`,
        'POST /api/orders',
      );
    });
  }

  selectOrder(id: string): void {
    if (id === this.#snapshot.currentId) return;
    this.#set({ currentId: id, questions: [], autoplay: false });
    this.#track();
  }

  async pay(): Promise<void> {
    const { session } = this.#snapshot;
    const id = this.#snapshot.currentId;
    if (!session || !id) return;
    await this.#act('pay', async (signal) => {
      await api.payDemoOrder(session.customer.token, id, signal);
      this.#put(await api.readOrder(session.customer.token, id, signal));
      this.#note(
        'The server signed the mock payment and the webhook settled it',
        'POST /api/demo/orders/:id/payment',
      );
    });
  }

  async setStatus(
    actor: 'customer' | 'restaurant' | 'rider',
    status: 'ACCEPTED' | 'READY' | 'PICKED_UP' | 'DELIVERED' | 'CANCELLED',
    id = this.#snapshot.currentId,
  ): Promise<void> {
    const { session } = this.#snapshot;
    if (!session || !id) return;
    await this.#act(status, async (signal) => {
      const { token } = session[actor];
      try {
        this.#put(await api.changeStatus(token, id, { status }, signal));
      } catch (error) {
        // Someone else may have moved the order. Show what is true now.
        if (problemFrom(error).status === 409)
          this.#put(await api.readOrder(session.customer.token, id, signal));
        throw error;
      }
      const words = {
        ACCEPTED: 'The restaurant accepted the paid order',
        READY:
          'The restaurant marked the food ready and queued it for dispatch',
        PICKED_UP: 'The rider collected the food',
        DELIVERED: 'The rider delivered the order',
        CANCELLED: `The ${actor} cancelled the order`,
      };
      this.#note(words[status], 'POST /api/orders/:id/status');
      if (finished(status)) {
        const { rider } = this.#snapshot;
        this.#set({
          rider: {
            ...rider,
            accepted: rider.accepted.filter((other) => other !== id),
            heading: null,
          },
        });
      }
      if (actor === 'rider' || status === 'CANCELLED')
        await this.#refreshRider();
      if (status === 'DELIVERED') await this.#countSlots(signal);
      if (!this.#working) this.#rest();
    });
  }

  /** Asks the server whether the delivery really gave its slot back. */
  async #countSlots(signal: AbortSignal): Promise<void> {
    const { session } = this.#snapshot;
    if (!session) return;
    const { pressure } = await api.readDemoOperations(
      session.rider.token,
      signal,
    );
    const free = pressure.unique_available_slots;
    const { capacity } = session.rider;
    this.#set({ released: { free, capacity } });
    this.#note(
      `The rider has ${free} of ${capacity} slots free again`,
      'GET /api/demo/operations',
    );
  }

  // The rider

  get #working(): boolean {
    return this.#snapshot.orders.some(({ order }) => !finished(order.status));
  }

  goOnline = (): void => {
    void this.#act('online', async () => {
      await this.#sendPosition();
      this.#goOnline();
      this.#note(
        'The rider reported a synthetic position and is online',
        'POST /api/riders/:id/location',
      );
    });
  };

  #goOnline(): void {
    this.#set({ rider: { ...this.#snapshot.rider, online: true } });
    if (this.#ping) return;
    const next = () => {
      this.#ping = setTimeout(() => {
        this.#sendPosition()
          .catch((error: unknown) => {
            // One missed position is normal. The next one repairs it.
            if (problemFrom(error).status === 401) this.#over();
          })
          .finally(() => {
            if (this.#ping) next();
          });
      }, pingMs);
    };
    next();
  }

  goOffline = (): void => {
    this.#stopTimers();
    this.#set({
      rider: { ...this.#snapshot.rider, online: false, heading: null },
    });
  };

  /** Nothing keeps reporting positions once there is no work left. */
  #rest(): void {
    this.#stopTimers();
    const { rider } = this.#snapshot;
    this.#set({ rider: { ...rider, online: false, heading: null } });
  }

  #stopTimers(): void {
    if (this.#ping) clearTimeout(this.#ping);
    if (this.#poll) clearTimeout(this.#poll);
    this.#ping = null;
    this.#poll = null;
  }

  async #sendPosition(): Promise<void> {
    const { session, rider } = this.#snapshot;
    if (!session) return;
    const { signal } = this.#scope;
    const from = this.#position ?? session.rider.location;
    const place =
      rider.heading === 'pickup'
        ? session.restaurant.location
        : rider.heading === 'delivery'
          ? session.customer.location
          : null;
    // Only a confirmed position becomes the start of the next step.
    const next = place ? stepTowards(from, place, metersPerPing) : from;
    const receipt = await api.sendLocation(
      session.rider.token,
      session.rider.id,
      next,
      signal,
    );
    if (signal.aborted) return;
    this.#position = { lat: receipt.lat, lng: receipt.lng };
    const { rider: now } = this.#snapshot;
    const there = place !== null && arrived(receipt, place);
    this.#set({
      rider: {
        ...now,
        receipt,
        heading: there && now.heading === rider.heading ? null : now.heading,
      },
    });
    if (there)
      this.#note(
        `The rider reached the ${rider.heading === 'pickup' ? 'restaurant' : 'customer'}`,
        'POST /api/riders/:id/location',
      );
  }

  ride(heading: 'pickup' | 'delivery'): void {
    const { rider } = this.#snapshot;
    if (rider.heading === heading) return;
    this.#set({ problem: null, rider: { ...rider, heading } });
    // The first step waits for the running interval, which keeps the cadence.
    if (!rider.online) this.#goOnline();
  }

  async takeOffer(offerId: string): Promise<void> {
    const { session } = this.#snapshot;
    if (!session) return;
    await this.#act('take', async (signal) => {
      const { id, token } = session.rider;
      try {
        const accepted = await api.acceptOffer(token, id, offerId, signal);
        const { rider } = this.#snapshot;
        this.#set({
          rider: {
            ...rider,
            accepted: [...new Set([...rider.accepted, accepted.order_id])],
            offers: rider.offers.filter((o) => o.offer_id !== offerId),
          },
        });
        this.#note(
          'The rider accepted the offer and one slot is taken',
          'POST /api/riders/:id/offers/:offerId/accept',
        );
      } finally {
        await this.#refreshRider();
      }
    });
  }

  /** Assignments and offers as the server sees them. */
  async #refreshRider(): Promise<void> {
    const { session } = this.#snapshot;
    if (!session) return;
    const { signal } = this.#scope;
    const { id, token } = session.rider;
    const [{ offers }, route] = await Promise.all([
      api.readOffers(token, id, signal),
      api.readRoute(token, id, signal),
    ]);
    if (signal.aborted) return;
    const known = this.#snapshot.rider.offers;
    this.#set({
      rider: {
        ...this.#snapshot.rider,
        offers,
        route,
        accepted: route.order_ids,
      },
    });
    for (const offer of offers)
      if (!known.some(({ offer_id }) => offer_id === offer.offer_id))
        this.#note(
          `The dispatch worker offered order ${offer.order_id.slice(0, 8)} to the rider`,
          'GET /api/riders/:id/offers',
        );
  }

  /** Offers are only looked for while a prepared order has no rider. */
  get #awaitingOffer(): boolean {
    const { orders, rider, phase } = this.#snapshot;
    return (
      phase === 'active' &&
      rider.online &&
      rider.offers.length === 0 &&
      orders.some(
        ({ order }) =>
          order.status === 'READY' && !rider.accepted.includes(order.id),
      )
    );
  }

  #watchOffers(): void {
    if (this.#poll || !this.#awaitingOffer) return;
    this.#poll = setTimeout(() => {
      const hidden = typeof document !== 'undefined' && document.hidden;
      (hidden ? Promise.resolve() : this.#refreshRider())
        .catch((error: unknown) => {
          if (problemFrom(error).status === 401) this.#over();
        })
        .finally(() => {
          this.#poll = null;
          this.#watchOffers();
        });
    }, offerPollMs);
  }

  /** Expired offers leave the list, and the worker makes a new one. */
  refreshOffers = (): void => {
    void this.#act('offers', () => this.#refreshRider());
  };

  // Tracking

  /** One stream for the order on the screen, and none for a finished one. */
  #track(): void {
    this.#tracking?.abort();
    this.#tracking = null;
    const { session } = this.#snapshot;
    const live = this.#current;
    if (!session || !live) return;
    const { id } = live.order;
    const abort = new AbortController();
    this.#tracking = abort;
    const update = (change: (order: LiveOrder) => LiveOrder) => {
      if (abort.signal.aborted) return;
      const { orders } = this.#snapshot;
      const at = orders.findIndex(({ order }) => order.id === id);
      const next = at < 0 ? undefined : change(orders[at]!);
      if (next && next !== orders[at])
        this.#set({
          orders: orders.map((entry, i) => (i === at ? next : entry)),
        });
    };
    void follow({
      path: `/api/orders/${id}/track`,
      token: session.customer.token,
      signal: AbortSignal.any([abort.signal, this.#scope.signal]),
      onEvent: (event) => update((order) => applyEvent(order, event)),
      onConnection: (connection) =>
        update((order) => ({ ...order, connection })),
    }).then((end) => {
      if (abort.signal.aborted) return;
      if (end.reason === 'refused') this.#fail('track', end.error);
      else if (end.reason === 'gave_up')
        this.#fail(
          'track',
          new ApiError(
            0,
            'TRACKING_LOST',
            'Live tracking could not be restored.',
          ),
        );
    });
  }

  reconnect = (): void => {
    this.#set({ problem: null });
    this.#track();
  };

  // Support

  async ask(question: string): Promise<void> {
    const { session, currentId } = this.#snapshot;
    const text = question.trim();
    if (!session || !currentId || !text) return;
    if (this.#snapshot.busy.has('ask')) return;
    const id = this.#nextId++;
    const mine = (questions: readonly Question[]) =>
      questions.some((entry) => entry.id === id);
    this.#set({
      questions: [
        ...this.#snapshot.questions,
        { id, question: text, answer: null },
      ],
    });
    const answered = await this.#act('ask', async (signal) => {
      const answer = await api.askSupport(
        session.customer.token,
        { order_id: currentId, question: text },
        signal,
      );
      // The person may be looking at another order by now.
      if (mine(this.#snapshot.questions))
        this.#set({
          questions: this.#snapshot.questions.map((entry) =>
            entry.id === id ? { ...entry, answer } : entry,
          ),
        });
    });
    if (!answered)
      this.#set({
        questions: this.#snapshot.questions.filter((entry) => entry.id !== id),
      });
  }

  // The guide

  /** The next step of the current order, through the same calls as the roles. */
  async advance(): Promise<void> {
    const { rider, currentId } = this.#snapshot;
    switch (this.step) {
      case 'order':
        return this.placeOrder();
      case 'pay':
        return this.pay();
      case 'accept':
        return this.setStatus('restaurant', 'ACCEPTED');
      case 'ready':
        return this.setStatus('restaurant', 'READY');
      case 'online':
        return this.goOnline();
      case 'take': {
        const offer = rider.offers.find((o) => o.order_id === currentId);
        return offer && this.takeOffer(offer.offer_id);
      }
      case 'approach':
        return this.ride('pickup');
      case 'collect':
        return this.setStatus('rider', 'PICKED_UP');
      case 'ride':
        return this.ride('delivery');
      case 'deliver':
        return this.setStatus('rider', 'DELIVERED');
      case 'offer':
      case null:
        return;
    }
  }

  setAutoplay(autoplay: boolean): void {
    this.#set({ autoplay, ...(autoplay ? { problem: null } : {}) });
  }

  #advancing: ReturnType<typeof setTimeout> | null = null;

  /** Called after every change: keeps polling and autoplay in step with it. */
  #continue(): void {
    this.#watchOffers();
    const { autoplay, busy, rider } = this.#snapshot;
    if (!autoplay || this.#advancing) return;
    if (this.step === null) {
      if (this.#current) this.#set({ autoplay: false });
      return;
    }
    if (busy.size || rider.heading || this.step === 'offer') return;
    // Slow enough to follow, and every step still waits for the last one.
    this.#advancing = setTimeout(() => {
      this.#advancing = null;
      const { autoplay: still, busy: now } = this.#snapshot;
      if (still && !now.size) void this.advance();
    }, 1400);
  }

  /** Meters left to the place the rider is heading for. */
  get distanceLeft(): number | null {
    const { session, rider } = this.#snapshot;
    if (!session || !rider.receipt || !rider.heading) return null;
    return metersBetween(
      rider.receipt,
      rider.heading === 'pickup'
        ? session.restaurant.location
        : session.customer.location,
    );
  }

  /** Continues what `suspend` stopped, or finds out what there is. */
  resume(): void {
    const { phase } = this.#snapshot;
    if (phase === 'idle' || phase === 'ended' || phase === 'disabled') return;
    if (phase !== 'active') return void this.open();
    this.#track();
    if (this.#snapshot.rider.online) this.#goOnline();
    this.#refreshRider().catch((error: unknown) => {
      if (problemFrom(error).status === 401) this.#over();
    });
  }

  /** Nothing runs while the page shows something else. Progress is kept. */
  suspend(): void {
    this.#save();
    this.#scope.abort();
    this.#scope = new AbortController();
    this.#tracking?.abort();
    this.#tracking = null;
    this.#stopTimers();
    if (this.#advancing) clearTimeout(this.#advancing);
    this.#advancing = null;
    if (this.#snapshot.autoplay) this.#set({ autoplay: false });
  }
}
