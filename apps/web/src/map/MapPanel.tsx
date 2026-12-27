import { X } from 'lucide-react';
import { lazy, Suspense, useCallback, useMemo, useRef, useState } from 'react';
import type { Player } from '../replay/player.ts';
import type { Selection } from '../replay/selection.ts';
import { focusOf } from '../replay/selection.ts';
import { summarize } from '../replay/selectors.ts';
import { plural } from '../ui/format.ts';
import { useMediaQuery, usePlayer } from '../ui/hooks.ts';
import { MapFrame, type MapStatus } from './MapFrame.tsx';
import { MapKey } from './MapKey.tsx';
import type { MapHandle } from './MapCanvas.tsx';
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
  const { orders, actors, scenario } = player.timeline.document;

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
      {status !== 'unsupported' && (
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
      <MapFrame
        status={status}
        commands={() => handle.current}
        caption={
          <>
            <p className="recorded">
              <span className="recorded-mark" aria-hidden="true" />
              Recorded simulation
            </p>
            <p className="scenario">
              {orders.length} synthetic orders, {actors.riders.length} riders
              <span>, {scenario.name} scenario</span>
            </p>
          </>
        }
        fallback="The recording still plays, and the inspector shows every order, rider and stop."
        keyOpen={keyChoice ?? roomy}
        onKey={setKeyChoice}
        mapKey={<MapKey layers={layers} onChange={setLayers} />}
        onCenter={focus ? () => handle.current?.centerSelection() : null}
        extra={
          selection && (
            <button
              type="button"
              className="button map-clear"
              onClick={() => onSelect(null)}
            >
              <X size={14} aria-hidden="true" />
              Clear selection
            </button>
          )
        }
      />
    </section>
  );
}
