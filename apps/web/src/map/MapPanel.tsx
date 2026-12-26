import { Layers2, LocateFixed, Maximize, Minus, Plus, X } from 'lucide-react';
import { lazy, Suspense, useCallback, useMemo, useRef, useState } from 'react';
import type { Player } from '../replay/player.ts';
import type { Selection } from '../replay/selection.ts';
import { focusOf } from '../replay/selection.ts';
import { summarize } from '../replay/selectors.ts';
import { IconButton } from '../ui/IconButton.tsx';
import { plural } from '../ui/format.ts';
import { useMediaQuery, usePlayer } from '../ui/hooks.ts';
import { MapKey } from './MapKey.tsx';
import type { MapHandle, MapStatus } from './MapCanvas.tsx';
import type { Layers } from './scene.ts';

// The map library is most of the page weight, so the panels appear first.
const MapCanvas = lazy(() => import('./MapCanvas.tsx'));

type Props = {
  player: Player;
  selection: Selection | null;
  reducedMotion: boolean;
  coveredBottom: () => number;
  onSelect: (selection: Selection | null) => void;
};

export function MapPanel(props: Props) {
  const { player, selection, reducedMotion, onSelect } = props;
  const { state } = usePlayer(player);
  const handle = useRef<MapHandle>(null);
  const roomy = useMediaQuery('(min-width: 1200px) and (min-height: 820px)');
  const [keyChoice, setKeyChoice] = useState<boolean | null>(null);
  const keyOpen = keyChoice ?? roomy;
  const [status, setStatus] = useState<MapStatus>('starting');
  const [layers, setLayers] = useState<Layers>({
    restaurants: true,
    destinations: true,
    idleRiders: true,
    sharedRoutes: true,
  });
  const focus = useMemo(() => focusOf(selection, state), [selection, state]);
  const summary = useMemo(() => summarize(state), [state]);
  const onStatus = useCallback((next: MapStatus) => setStatus(next), []);
  const unavailable = status === 'unsupported';

  return (
    <section
      className="map-panel"
      aria-label="Map"
      data-status={status}
      data-focus-rider={focus?.rider ?? ''}
      data-focus-stops={focus?.stops.length ?? 0}
    >
      <p className="sr-only">
        {plural(summary.active, 'active order')} and{' '}
        {plural(summary.workingRiders, 'working rider')} are on the map. The
        inspector lists each one with its restaurant, rider and stops.
      </p>
      {unavailable ? (
        <div className="map-unavailable">
          <h2>The map needs WebGL</h2>
          <p>
            This browser cannot draw it. The recording still plays, and the
            inspector shows every order, rider and stop.
          </p>
        </div>
      ) : (
        <Suspense fallback={null}>
          <MapCanvas
            ref={handle}
            player={player}
            selection={selection}
            layers={layers}
            reducedMotion={reducedMotion}
            coveredBottom={props.coveredBottom}
            onStatus={onStatus}
            onSelect={onSelect}
          />
        </Suspense>
      )}
      {status === 'starting' && (
        <p className="map-note" role="status">
          Drawing the map
        </p>
      )}
      {status === 'offline' && (
        <p className="map-note" role="status">
          Online streets are unavailable. Showing the built-in map.
          <button
            type="button"
            className="link"
            onClick={() => handle.current?.retryStreets()}
          >
            Try again
          </button>
        </p>
      )}
      {!unavailable && (
        <>
          <div className="map-controls">
            <div role="group" aria-label="Map view">
              <IconButton
                label="Zoom in"
                tip="left"
                onClick={() => handle.current?.zoom(1)}
              >
                <Plus size={17} />
              </IconButton>
              <IconButton
                label="Zoom out"
                tip="left"
                onClick={() => handle.current?.zoom(-1)}
              >
                <Minus size={17} />
              </IconButton>
              <IconButton
                label="Show the whole area"
                tip="left"
                onClick={() => handle.current?.fitAll()}
              >
                <Maximize size={15} />
              </IconButton>
              <IconButton
                label="Center the selection"
                tip="left"
                disabled={!focus}
                onClick={() => handle.current?.centerSelection()}
              >
                <LocateFixed size={16} />
              </IconButton>
            </div>
            <IconButton
              label={keyOpen ? 'Hide map key' : 'Show map key'}
              tip="left"
              className="map-key-toggle"
              aria-expanded={keyOpen}
              onClick={() => setKeyChoice(!keyOpen)}
            >
              <Layers2 size={16} />
            </IconButton>
          </div>
          {selection && (
            <button
              type="button"
              className="button map-clear"
              onClick={() => onSelect(null)}
            >
              <X size={14} aria-hidden="true" />
              Clear selection
            </button>
          )}
          {keyOpen && <MapKey layers={layers} onChange={setLayers} />}
        </>
      )}
    </section>
  );
}
