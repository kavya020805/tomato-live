import { useCallback, useSyncExternalStore } from 'react';

export const modes = {
  simulation: { path: '/', name: 'Simulation' },
  demo: { path: '/demo', name: 'Live demo' },
  operations: { path: '/operations', name: 'Operations' },
} as const;
export type Mode = keyof typeof modes;

export function modeOf(path: string): Mode {
  const clean = path.replace(/\/+$/, '') || '/';
  const found = (Object.keys(modes) as Mode[]).find(
    (mode) => modes[mode].path === clean,
  );
  return found ?? 'simulation';
}

const changed = 'tomato-live:mode';

const subscribe = (listener: () => void) => {
  window.addEventListener('popstate', listener);
  window.addEventListener(changed, listener);
  return () => {
    window.removeEventListener('popstate', listener);
    window.removeEventListener(changed, listener);
  };
};

/** The address names the mode, so it can be shared, reloaded and left again. */
export function useMode(): [Mode, (mode: Mode) => void] {
  const mode = useSyncExternalStore(subscribe, () => modeOf(location.pathname));
  const go = useCallback((next: Mode) => {
    if (modeOf(location.pathname) === next) return;
    history.pushState(null, '', modes[next].path);
    window.dispatchEvent(new Event(changed));
  }, []);
  return [mode, go];
}
