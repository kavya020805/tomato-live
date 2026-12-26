import 'maplibre-gl/dist/maplibre-gl.css';
import { useEffect, useImperativeHandle, useRef, type Ref } from 'react';
import type { Player } from '../replay/player.ts';
import type { Selection } from '../replay/selection.ts';
import { mapFont } from './style.ts';
import { ReplayMap, type BaseMap } from './ReplayMap.ts';
import type { Layers } from './scene.ts';

export type MapStatus = 'starting' | 'unsupported' | BaseMap;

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

/** Connects the map object to React. It renders one empty element. */
export default function MapCanvas(props: Props) {
  const { ref, player, selection, layers, reducedMotion } = props;
  const { coveredBottom, onStatus, onSelect } = props;
  const container = useRef<HTMLDivElement>(null);
  const map = useRef<ReplayMap | null>(null);
  const latest = useRef({ selection, layers });

  useEffect(() => {
    latest.current = { selection, layers };
  });

  useEffect(() => {
    let cancelled = false;
    onStatus('starting');
    // Labels are drawn with the page font, which must be there first.
    void document.fonts
      .load(`16px "${mapFont[0]}"`)
      .catch(() => [])
      .then(() => {
        if (cancelled || !container.current) return;
        try {
          map.current = new ReplayMap({
            container: container.current,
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
          });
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
  }, [player, reducedMotion, coveredBottom, onSelect, onStatus]);

  useEffect(() => {
    map.current?.select(selection);
    if (selection) map.current?.reveal();
  }, [selection]);

  useEffect(() => map.current?.setLayers(layers), [layers]);

  useImperativeHandle(
    ref,
    () => ({
      zoom: (direction) => map.current?.zoom(direction),
      fitAll: () => map.current?.fitAll(),
      centerSelection: () => map.current?.centerSelection(),
      retryStreets: () => map.current?.retryStreets(),
    }),
    [],
  );

  return <div ref={container} className="map-canvas" />;
}
