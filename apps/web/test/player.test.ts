import { describe, expect, it, vi } from 'vitest';
import { PlaybackClock } from '../src/replay/clock.ts';
import { Player } from '../src/replay/player.ts';
import { Timeline } from '../src/replay/timeline.ts';
import { parseReplay } from '../src/replay/validate.ts';
import { smallRecording } from './fixture.ts';

describe('playback clock', () => {
  it('multiplies elapsed time by the playback speed only', () => {
    const clock = new PlaybackClock(100_000);
    clock.speed = 4;
    clock.play();
    clock.advance(100);
    expect(clock.position).toBe(400);
    clock.pause();
    clock.advance(100);
    expect(clock.position).toBe(400);
    clock.play();
    clock.speed = 1;
    clock.advance(100);
    expect(clock.position).toBe(500);
  });

  it('does not jump after the tab was hidden', () => {
    const clock = new PlaybackClock(100_000);
    clock.speed = 1;
    clock.play();
    clock.advance(60_000);
    expect(clock.position).toBe(250);
    clock.advance(-50);
    expect(clock.position).toBe(250);
  });

  it('stops at the end and starts over from there', () => {
    const clock = new PlaybackClock(1000);
    clock.seek(5000);
    expect(clock).toMatchObject({ position: 1000, ended: true });
    clock.play();
    expect(clock).toMatchObject({ position: 0, playing: true, ended: false });
    clock.seek(-5);
    expect(clock.position).toBe(0);
  });
});

/** Frames that run only when the test says so. */
function manualFrames() {
  let pending: ((now: number) => void) | null = null;
  let now = 0;
  return {
    frames: {
      request: (callback: (now: number) => void) => {
        pending = callback;
        return 1;
      },
      cancel: () => {
        pending = null;
      },
    },
    run(count: number, step = 16) {
      for (let i = 0; i < count && pending; i += 1) {
        const callback = pending as (now: number) => void;
        pending = null;
        now += step;
        callback(now);
      }
    },
    get idle() {
      return pending === null;
    },
  };
}

const setup = (position = 0) => {
  const manual = manualFrames();
  const timeline = new Timeline(parseReplay(smallRecording()).document);
  return {
    manual,
    player: new Player(timeline, position, manual.frames),
  };
};

describe('player', () => {
  it('runs one loop however often play is called and none when paused', () => {
    const { manual, player } = setup();
    const frame = vi.fn();
    player.onFrame(frame);
    player.play();
    player.play();
    frame.mockClear();
    manual.run(10);
    expect(frame).toHaveBeenCalledTimes(10);
    expect(player.position).toBe(9 * 16 * 8);
    player.pause();
    expect(manual.idle).toBe(true);
  });

  it('skips frames of a fast screen without losing time', () => {
    const { manual, player } = setup();
    const frame = vi.fn();
    player.setSpeed(1);
    player.play();
    player.onFrame(frame);
    manual.run(101, 7);
    expect(player.position).toBe(700);
    expect(frame).toHaveBeenCalledTimes(51);
  });

  it('tells views about changed state only', () => {
    const { manual, player } = setup(30_000);
    player.setSpeed(1);
    player.play();
    const listener = vi.fn();
    player.subscribe(listener);
    manual.run(200);
    expect(player.position).toBeGreaterThan(33_000);
    expect(listener).not.toHaveBeenCalled();
  });

  it('shows the same state after a seek as after playing there', () => {
    const played = setup(9000);
    played.player.play();
    while (played.player.position < 26_000) played.manual.run(1);
    played.player.pause();
    const jumped = setup(95_000);
    jumped.player.seek(played.player.position);
    expect(jumped.player.getSnapshot().state).toEqual(
      played.player.getSnapshot().state,
    );
  });

  it('ends once, publishes the end and can restart', () => {
    const { manual, player } = setup(99_000);
    player.play();
    manual.run(100, 100);
    expect(player.getSnapshot()).toMatchObject({ ended: true, playing: false });
    expect(manual.idle).toBe(true);
    player.restart();
    expect(player.position).toBe(0);
    expect(player.getSnapshot()).toMatchObject({
      ended: false,
      playing: false,
    });
  });

  it('keeps playing through a seek and stops when disposed', () => {
    const { manual, player } = setup();
    player.play();
    manual.run(2);
    player.seek(50_000);
    manual.run(2);
    expect(player.position).toBeGreaterThan(50_000);
    player.dispose();
    expect(manual.idle).toBe(true);
  });
});
