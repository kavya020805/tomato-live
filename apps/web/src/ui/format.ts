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
