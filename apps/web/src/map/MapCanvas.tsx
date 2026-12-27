import 'maplibre-gl/dist/maplibre-gl.css';
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  type Ref,
} from 'react';
import type { Player } from '../replay/player.ts';
import type { Selection } from '../replay/selection.ts';
import type { MapStatus } from './MapFrame.tsx';
import { ReplayMap } from './ReplayMap.ts';
import type { Layers } from './scene.ts';
import { useMap } from './useMap.ts';

export type MapHandle = Pick<
  ReplayMap,
  'zoom' | 'fitAll' | 'centerSelection' | 'retryStreets'
>;

type Props = {
  ref: Ref<MapHandle>;
  player: Player;
  selection: Selection | null;
  layers: Layers;
  reducedMotion: boolean;
  coveredBottom: () => number;
  onStatus: (status: MapStatus) => void;
  onSelect: (selection: Selection | null) => void;
};

/** Connects the replay map to React. It renders one empty element. */
export default function MapCanvas(props: Props) {
  const { ref, player, selection, layers, reducedMotion } = props;
  const { coveredBottom, onStatus, onSelect } = props;
  const latest = useRef({ selection, layers });
  useEffect(() => {
    latest.current = { selection, layers };
  });
  const create = useCallback(
    (container: HTMLElement) =>
      new ReplayMap({
        container,
        player,
        reducedMotion,
        coveredBottom,
        ...latest.current,
        onSelect,
        onReady: () => {
          performance.mark('map-ready');
          onStatus('loading');
        },
        onBase: onStatus,
      }),
    [player, reducedMotion, coveredBottom, onSelect, onStatus],
  );
  const [container, map] = useMap(create, onStatus);

  useEffect(() => {
    map.current?.select(selection);
    if (selection) map.current?.reveal();
  }, [selection, map]);

  useEffect(() => map.current?.setLayers(layers), [layers, map]);

  useImperativeHandle(
    ref,
    () => ({
      zoom: (direction) => map.current?.zoom(direction),
      fitAll: () => map.current?.fitAll(),
      centerSelection: () => map.current?.centerSelection(),
      retryStreets: () => map.current?.retryStreets(),
    }),
    [map],
  );

  return <div ref={container} className="map-canvas" />;
}
