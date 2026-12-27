import {
  lazy,
  Suspense,
  useCallback,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { Point } from '../api/types.ts';
import { useReducedMotion } from '../ui/hooks.ts';
import type { LiveScene } from './LiveMap.ts';
import { MapFrame, type MapCommands, type MapStatus } from './MapFrame.tsx';

const LiveCanvas = lazy(() => import('./LiveCanvas.tsx'));

type Props = {
  title: string;
  home: Point[];
  scene: LiveScene;
  caption: ReactNode;
  fallback: string;
  mapKey: ReactNode;
  keyStartsOpen?: boolean;
  coveredBottom: () => number;
  onZone?: (id: string | null) => void;
  summary: string;
  extra?: ReactNode;
};

const nothing = () => undefined;

export function LivePanel(props: Props) {
  const { scene, onZone = nothing } = props;
  const handle = useRef<MapCommands>(null);
  const reducedMotion = useReducedMotion();
  const [status, setStatus] = useState<MapStatus>('starting');
  const [keyOpen, setKeyOpen] = useState(props.keyStartsOpen ?? false);
  const onStatus = useCallback((next: MapStatus) => setStatus(next), []);
  return (
    <section
      className="map-panel"
      aria-label="Map"
      data-status={status}
      data-rider={scene.rider ? (scene.rider.stale ? 'stale' : 'shown') : ''}
      data-zones={scene.zones.length}
    >
      <p className="sr-only">{props.summary}</p>
      {status !== 'unsupported' && (
        <Suspense fallback={null}>
          <LiveCanvas
            ref={handle}
            title={props.title}
            home={props.home}
            scene={scene}
            reducedMotion={reducedMotion}
            coveredBottom={props.coveredBottom}
            onStatus={onStatus}
            onZone={onZone}
          />
        </Suspense>
      )}
      <MapFrame
        status={status}
        commands={() => handle.current}
        caption={props.caption}
        fallback={props.fallback}
        mapKey={props.mapKey}
        keyOpen={keyOpen}
        onKey={setKeyOpen}
        extra={props.extra}
      />
    </section>
  );
}
