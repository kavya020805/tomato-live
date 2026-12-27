import { useEffect, useRef, type RefObject } from 'react';
import { mapFont } from './style.ts';
import type { MapStatus } from './MapFrame.tsx';

type Disposable = { dispose: () => void };

/**
 * Keeps one map object for as long as `create` stays the same. The labels are
 * drawn with the page font, which must be there first.
 */
export function useMap<T extends Disposable>(
  create: (container: HTMLElement) => T,
  onStatus: (status: MapStatus) => void,
): [RefObject<HTMLDivElement | null>, RefObject<T | null>] {
  const container = useRef<HTMLDivElement>(null);
  const map = useRef<T | null>(null);
  useEffect(() => {
    let cancelled = false;
    onStatus('starting');
    void document.fonts
      .load(`16px "${mapFont[0]}"`)
      .catch(() => [])
      .then(() => {
        if (cancelled || !container.current) return;
        try {
          map.current = create(container.current);
        } catch (error) {
          console.warn('The map could not start.', error);
          onStatus('unsupported');
        }
      });
    return () => {
      cancelled = true;
      map.current?.dispose();
      map.current = null;
    };
  }, [create, onStatus]);
  return [container, map];
}
