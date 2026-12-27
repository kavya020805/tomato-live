import type { DemoSession, Item, Point } from '../api/types.ts';

/**
 * What a reload needs to continue. It stays in this tab, holds only the tokens
 * of the visitor's own demonstration, and disappears with the tab.
 */
export type Saved = {
  session: DemoSession;
  orders: string[];
  current: string | null;
  accepted: string[];
  position: Point | null;
  online: boolean;
  /** A checkout whose result is unknown. The same key makes retrying safe. */
  checkout: { key: string; items: Item[] } | null;
};

const key = 'tomato-live.demo';

export type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** The storage of this tab, or nothing where the browser blocks it. */
export function tabStorage(): Store {
  try {
    return sessionStorage;
  } catch {
    return {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined,
    };
  }
}

export function load(store: Store, now = Date.now()): Saved | null {
  try {
    const saved = JSON.parse(store.getItem(key) ?? 'null') as Saved | null;
    if (
      saved &&
      typeof saved.session.customer.token === 'string' &&
      typeof saved.session.restaurant.token === 'string' &&
      typeof saved.session.rider.token === 'string' &&
      Array.isArray(saved.orders) &&
      Array.isArray(saved.accepted) &&
      Date.parse(saved.session.expires_at) > now
    )
      return saved;
  } catch {
    // Unreadable or blocked storage means there is nothing to continue.
  }
  clear(store);
  return null;
}

export function save(store: Store, saved: Saved): void {
  try {
    store.setItem(key, JSON.stringify(saved));
  } catch {
    // The demonstration still works. Only a reload would not continue it.
  }
}

export function clear(store: Store): void {
  try {
    store.removeItem(key);
  } catch {
    // Nothing was stored.
  }
}
