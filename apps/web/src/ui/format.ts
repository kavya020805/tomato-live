/** Playhead and event times, counted from the start of the recording. */
export function clockTime(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

export function spokenTime(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const part = (count: number, unit: string) =>
    `${count} ${unit}${count === 1 ? '' : 's'}`;
  return minutes
    ? `${part(minutes, 'minute')} ${part(seconds % 60, 'second')}`
    : part(seconds, 'second');
}

/** A measured length with a unit that keeps it readable. */
export function duration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)} s`;
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)} min ${whole % 60} s`;
}

/** Recorded estimates are in real seconds. */
export const minutes = (seconds: number) =>
  Math.max(1, Math.round(seconds / 60));

export const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

/** How long ago something happened, in the unit people would use. */
export function ago(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 2) return 'just now';
  if (seconds < 90) return `${seconds} s ago`;
  return `${Math.round(seconds / 60)} min ago`;
}

/** A length in whole seconds or minutes. */
export function span(seconds: number): string {
  if (seconds < 90) return `${Math.round(seconds)} s`;
  const whole = Math.round(seconds / 60);
  return whole < 90 ? `${whole} min` : `${Math.round(whole / 60)} h`;
}

export const wallClock = (time: string | number) =>
  new Date(time).toLocaleTimeString('en-GB');

/** `DISPATCH_WAIT` becomes "Dispatch wait". */
export function words(code: string): string {
  const text = code.toLowerCase().replaceAll('_', ' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}
