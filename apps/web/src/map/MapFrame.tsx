import { Layers2, LocateFixed, Maximize, Minus, Plus } from 'lucide-react';
import type { ReactNode } from 'react';
import { IconButton } from '../ui/IconButton.tsx';
import type { BaseMap } from './CityMap.ts';

export type MapStatus = 'starting' | 'unsupported' | BaseMap;

export type MapCommands = {
  zoom: (direction: 1 | -1) => void;
  fitAll: () => void;
  retryStreets: () => void;
};

type Props = {
  status: MapStatus;
  commands: () => MapCommands | null;
  /** What this map shows, and whether it is recorded or current. */
  caption: ReactNode;
  /** What still works without a map. */
  fallback: string;
  mapKey: ReactNode;
  keyOpen: boolean;
  onKey: (open: boolean) => void;
  /** Leaves the button out if there is nothing to select. */
  onCenter?: (() => void) | null;
  extra?: ReactNode;
};

/** Everything around the map itself: its name, its state and its controls. */
export function MapFrame(props: Props) {
  const { status, commands, keyOpen, onKey, onCenter } = props;
  const unavailable = status === 'unsupported';
  return (
    <>
      {unavailable && (
        <div className="map-unavailable">
          <h2>The map needs WebGL</h2>
          <p>This browser cannot draw it. {props.fallback}</p>
        </div>
      )}
      <div className="map-top">
        <div className="map-caption">{props.caption}</div>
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
              onClick={() => commands()?.retryStreets()}
            >
              Try again
            </button>
          </p>
        )}
        {!unavailable && props.extra}
      </div>
      {!unavailable && (
        <>
          <div className="map-controls">
            <div role="group" aria-label="Map view">
              <IconButton
                label="Zoom in"
                tip="left"
                onClick={() => commands()?.zoom(1)}
              >
                <Plus size={17} />
              </IconButton>
              <IconButton
                label="Zoom out"
                tip="left"
                onClick={() => commands()?.zoom(-1)}
              >
                <Minus size={17} />
              </IconButton>
              <IconButton
                label="Show the whole area"
                tip="left"
                onClick={() => commands()?.fitAll()}
              >
                <Maximize size={15} />
              </IconButton>
              {onCenter !== undefined && (
                <IconButton
                  label="Center the selection"
                  tip="left"
                  disabled={!onCenter}
                  onClick={() => onCenter?.()}
                >
                  <LocateFixed size={16} />
                </IconButton>
              )}
            </div>
            <IconButton
              label={keyOpen ? 'Hide map key' : 'Show map key'}
              tip="left"
              className="map-key-toggle"
              aria-expanded={keyOpen}
              onClick={() => onKey(!keyOpen)}
            >
              <Layers2 size={16} />
            </IconButton>
          </div>
          {keyOpen && props.mapKey}
        </>
      )}
    </>
  );
}
