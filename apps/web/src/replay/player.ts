import { PlaybackClock, type Speed } from './clock.ts';
import type { ReplayState } from './state.ts';
import type { Timeline } from './timeline.ts';

export type PlayerSnapshot = {
  state: ReplayState;
  playing: boolean;
  speed: Speed;
  ended: boolean;
};

/** The browser's frame functions, replaceable in tests. */
export type Frames = {
  request: (callback: (now: number) => void) => number;
  cancel: (handle: number) => void;
};

const browserFrames: Frames = {
  request: (callback) => requestAnimationFrame(callback),
  cancel: (handle) => cancelAnimationFrame(handle),
};

/** While playing, views are told about new state at most this often. */
const publishEvery = 100;

/** Screens above 90 Hz skip frames. Riders move less than a pixel in one. */
const shortestFrame = 11;

/**
 * Runs the one animation loop of the page. Frame listeners get the position on
 * every frame and must stay cheap. Snapshot listeners hear only about changed
 * state or controls, so React does not render per frame.
 */
export class Player {
  readonly timeline: Timeline;
  readonly #clock: PlaybackClock;
  readonly #frames: Frames;
  readonly #frameListeners = new Set<(position: number) => void>();
  readonly #listeners = new Set<() => void>();
  #snapshot: PlayerSnapshot;
  #handle: number | null = null;
  #lastFrame: number | null = null;
  #lastPublish = 0;

  constructor(timeline: Timeline, position = 0, frames = browserFrames) {
    this.timeline = timeline;
    this.#frames = frames;
    this.#clock = new PlaybackClock(timeline.duration);
    this.#clock.seek(position);
    this.#snapshot = this.#read();
  }

  get position(): number {
    return this.#clock.position;
  }

  getSnapshot = (): PlayerSnapshot => this.#snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  onFrame = (listener: (position: number) => void): (() => void) => {
    this.#frameListeners.add(listener);
    return () => this.#frameListeners.delete(listener);
  };

  play = (): void => {
    this.#clock.play();
    this.#changed();
    this.#schedule();
  };

  pause = (): void => {
    this.#clock.pause();
    this.#stop();
    this.#changed();
  };

  toggle = (): void => {
    if (this.#clock.playing) this.pause();
    else this.play();
  };

  seek = (position: number): void => {
    this.#clock.seek(position);
    if (!this.#clock.playing) this.#stop();
    this.#changed();
  };

  restart = (): void => this.seek(0);

  setSpeed = (speed: Speed): void => {
    this.#clock.speed = speed;
    this.#changed();
  };

  dispose(): void {
    this.#stop();
    this.#listeners.clear();
    this.#frameListeners.clear();
  }

  #read(): PlayerSnapshot {
    const { position, playing, speed, ended } = this.#clock;
    return { state: this.timeline.stateAt(position), playing, speed, ended };
  }

  #publish(): void {
    const next = this.#read();
    const last = this.#snapshot;
    if (
      next.state === last.state &&
      next.playing === last.playing &&
      next.speed === last.speed &&
      next.ended === last.ended
    )
      return;
    this.#snapshot = next;
    for (const listener of this.#listeners) listener();
  }

  #changed(): void {
    this.#publish();
    this.#announceFrame();
  }

  #announceFrame(): void {
    for (const listener of this.#frameListeners) listener(this.#clock.position);
  }

  #schedule(): void {
    if (this.#handle === null) this.#handle = this.#frames.request(this.#tick);
  }

  #stop(): void {
    if (this.#handle !== null) this.#frames.cancel(this.#handle);
    this.#handle = null;
    this.#lastFrame = null;
  }

  #tick = (now: number): void => {
    this.#handle = null;
    if (this.#lastFrame !== null && now - this.#lastFrame < shortestFrame)
      return this.#schedule();
    this.#clock.advance(this.#lastFrame === null ? 0 : now - this.#lastFrame);
    this.#lastFrame = now;
    if (!this.#clock.playing) {
      this.#stop();
      return this.#changed();
    }
    if (now - this.#lastPublish >= publishEvery) {
      this.#lastPublish = now;
      this.#publish();
    }
    this.#announceFrame();
    this.#schedule();
  };
}
