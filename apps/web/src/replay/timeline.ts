import {
  applyEvents,
  initialState,
  type ReplayState,
  type StateEvent,
} from './state.ts';
import { countUpTo } from './search.ts';
import {
  buildTracks,
  positionAt,
  type RiderPosition,
  type Track,
} from './tracks.ts';
import type { ReplayDocument } from './types.ts';

const checkpointEvery = 64;

/**
 * The indexed recording. `stateAt` depends only on the requested time, never on
 * the path the playhead took. Checkpoints keep a jump to under 64 events.
 */
export class Timeline {
  readonly document: ReplayDocument;
  readonly duration: number;
  readonly events: readonly StateEvent[];
  readonly eventsByOrder: ReadonlyMap<string, readonly StateEvent[]>;
  readonly eventsByRider: ReadonlyMap<string, readonly StateEvent[]>;
  readonly tracks: ReadonlyMap<string, Track>;
  readonly #times: Float64Array;
  readonly #checkpoints: ReplayState[];
  #cursor: { count: number; state: ReplayState };

  constructor(document: ReplayDocument) {
    this.document = document;
    this.duration = document.clock.duration_ms;
    this.events = document.events.filter(
      (event): event is StateEvent => event.type !== 'rider_moved',
    );
    this.#times = Float64Array.from(this.events, ({ t_ms }) => t_ms);
    this.tracks = buildTracks(document);

    const byOrder = new Map<string, StateEvent[]>();
    const byRider = new Map<string, StateEvent[]>();
    const add = (
      index: Map<string, StateEvent[]>,
      alias: string,
      event: StateEvent,
    ) => {
      const own = index.get(alias);
      if (own) own.push(event);
      else index.set(alias, [event]);
    };
    for (const event of this.events) {
      if ('order' in event) add(byOrder, event.order, event);
      if ('rider' in event) add(byRider, event.rider, event);
    }
    this.eventsByOrder = byOrder;
    this.eventsByRider = byRider;

    let state = initialState(document);
    this.#checkpoints = [state];
    for (let at = 0; at < this.events.length; at += checkpointEvery) {
      state = applyEvents(
        state,
        this.events,
        at,
        Math.min(at + checkpointEvery, this.events.length),
      );
      this.#checkpoints.push(state);
    }
    this.#cursor = { count: 0, state: this.#checkpoints[0]! };
  }

  /** Returns the same object while no recorded event lies in between. */
  stateAt(time: number): ReplayState {
    const count = countUpTo(this.#times, time);
    if (count === this.#cursor.count) return this.#cursor.state;
    const near =
      this.#cursor.count < count &&
      count - this.#cursor.count <= checkpointEvery;
    const checkpoint = Math.floor(count / checkpointEvery);
    const base = near
      ? this.#cursor
      : {
          count: checkpoint * checkpointEvery,
          state: this.#checkpoints[checkpoint]!,
        };
    const state = applyEvents(base.state, this.events, base.count, count);
    this.#cursor = { count, state };
    return state;
  }

  /** Index into `events` of the first one after the given time. */
  eventCountAt(time: number): number {
    return countUpTo(this.#times, time);
  }

  positionOf(rider: string, time: number, smooth = true): RiderPosition {
    const track = this.tracks.get(rider);
    if (!track) throw new Error(`Unknown rider ${rider}`);
    return positionAt(track, time, this.document.clock.gps_interval_ms, smooth);
  }
}
