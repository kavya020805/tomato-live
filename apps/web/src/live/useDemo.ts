import { useSyncExternalStore } from 'react';
import type { Demo, DemoSnapshot } from './Demo.ts';

export const useDemo = (demo: Demo): DemoSnapshot =>
  useSyncExternalStore(demo.subscribe, demo.getSnapshot);
