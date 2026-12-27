import 'maplibre-gl/dist/maplibre-gl.css';
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  type Ref,
} from 'react';
import type { Point } from '../api/types.ts';
import { LiveMap, type LiveScene } from './LiveMap.ts';
import type { MapCommands, MapStatus } from './MapFrame.tsx';
import { useMap } from './useMap.ts';

type Props = {
  ref: Ref<MapCommands>;
  title: string;
  /** The camera returns here, and moves by itself only when this changes. */
  home: Point[];
  scene: LiveScene;
  reducedMotion: boolean;
  coveredBottom: () => number;
  onStatus: (status: MapStatus) => void;
  onZone: (id: string | null) => void;
};

/** Connects the live map to React. A new position never rebuilds the map. */
export default function LiveCanvas(props: Props) {
  const { ref, title, home, scene, reducedMotion } = props;
  const { coveredBottom, onStatus, onZone } = props;
  const latest = useRef({ scene, home });
  useEffect(() => {
    latest.current = { scene, home };
  });
  const create = useCallback(
    (container: HTMLElement) => {
      const map: LiveMap = new LiveMap({
        container,
        title,
        home: latest.current.home,
        reducedMotion,
        coveredBottom,
        onReady: () => {
          map.show(latest.current.scene);
          onStatus('loading');
        },
        onBase: onStatus,
        onZone,
      });
      return map;
    },
    [title, reducedMotion, coveredBottom, onStatus, onZone],
  );
  const [container, map] = useMap(create, onStatus);

  useEffect(() => map.current?.show(scene), [scene, map]);
  useEffect(() => {
    map.current?.setHome(home);
    map.current?.fitAll();
  }, [home, map]);

  useImperativeHandle(
    ref,
    () => ({
      zoom: (direction) => map.current?.zoom(direction),
      fitAll: () => map.current?.fitAll(),
      retryStreets: () => map.current?.retryStreets(),
    }),
    [map],
  );

  return <div ref={container} className="map-canvas" />;
}
