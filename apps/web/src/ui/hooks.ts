import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import type { Player } from '../replay/player.ts';

export const usePlayer = (player: Player) =>
  useSyncExternalStore(player.subscribe, player.getSnapshot);

/** The position rounded down, so a view renders once per step at most. */
export function usePosition(player: Player, step = 1000): number {
  return useSyncExternalStore(
    player.onFrame,
    useCallback(
      () => Math.floor(player.position / step) * step,
      [player, step],
    ),
  );
}

export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (listener: () => void) => {
      const media = matchMedia(query);
      media.addEventListener('change', listener);
      return () => media.removeEventListener('change', listener);
    },
    [query],
  );
  return useSyncExternalStore(subscribe, () => matchMedia(query).matches);
}

const sheetHandle = 48;

/**
 * How much of the map an open sheet hides, read when the camera moves. The
 * sheet may still be sliding by then, so the state of its button decides and
 * not the position on screen.
 */
export function coveredBottom(): number {
  const sheet = document.querySelector<HTMLElement>('.inspector');
  const open = sheet?.querySelector('.sheet-handle[aria-expanded="true"]');
  return sheet && open && getComputedStyle(sheet).position === 'fixed'
    ? sheet.offsetHeight - sheetHandle
    : 0;
}

/** The time, for ages that grow without any news. */
export function useNow(everyMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(timer);
  }, [everyMs]);
  return now;
}

export const useReducedMotion = () =>
  useMediaQuery('(prefers-reduced-motion: reduce)');

/** Runs the handler for keys that no control has used itself. */
export function useShortcuts(handler: (event: KeyboardEvent) => void): void {
  useEffect(() => {
    const listen = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey) return;
      if (event.altKey || document.querySelector('dialog[open]')) return;
      handler(event);
    };
    window.addEventListener('keydown', listen);
    return () => window.removeEventListener('keydown', listen);
  }, [handler]);
}

export function useCopied(): [boolean, (text: string) => void] {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = (text: string) =>
    void navigator.clipboard.writeText(text).then(
      () => setCopied(true),
      () => setCopied(false),
    );
  return [copied, copy];
}
