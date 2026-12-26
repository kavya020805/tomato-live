export const speeds = [1, 2, 4, 8, 16, 32] as const;
export type Speed = (typeof speeds)[number];

/** A frame gap above this is a hidden tab or a stall, not elapsed playback. */
const longestStep = 250;

/**
 * Position in recording time. `speed` is how fast the recording is presented
 * and has nothing to do with the travel scale the simulator used.
 */
export class PlaybackClock {
  readonly duration: number;
  position = 0;
  playing = false;
  speed: Speed = 8;

  constructor(duration: number) {
    this.duration = duration;
  }

  get ended(): boolean {
    return this.position >= this.duration;
  }

  play(): void {
    if (this.ended) this.position = 0;
    this.playing = true;
  }

  pause(): void {
    this.playing = false;
  }

  seek(position: number): void {
    this.position = Math.min(Math.max(position, 0), this.duration);
    if (this.ended) this.playing = false;
  }

  /** Moves by elapsed real time and stops at the end. */
  advance(elapsed: number): void {
    if (!this.playing) return;
    this.seek(
      this.position + Math.min(Math.max(elapsed, 0), longestStep) * this.speed,
    );
  }
}
