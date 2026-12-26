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
