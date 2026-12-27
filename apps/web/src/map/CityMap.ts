import {
  Map as MapLibreMap,
  setWorkerUrl,
  type LngLatBoundsLike,
} from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import type { Point } from '../replay/types.ts';
import type { Project } from './painter.ts';
import { baseStyle, localLayers, onlineLayers } from './style.ts';

setWorkerUrl(workerUrl);

/**
 * `loading` shows the bundled map while tiles are on their way, `online` shows
 * the tiles, and `offline` means they failed and the bundled map stays.
 */
export type BaseMap = 'loading' | 'online' | 'offline';

export type Area = [west: number, south: number, east: number, north: number];

export type CityOptions = {
  container: HTMLElement;
  title: string;
  area: Area;
  reducedMotion: boolean;
  /** Pixels at the bottom of the map that a sheet hides. */
  coveredBottom: () => number;
  /** The style is there, so a scene can add its canvas and start. */
  onReady: (above: HTMLElement) => void;
  onBase: (base: BaseMap) => void;
  onResize: (width: number, height: number) => void;
  onRender: () => void;
  onClick: (spot: { x: number; y: number }) => void;
  /** Whether something under the pointer reacts to a click. */
  onHover: (spot: { x: number; y: number }) => boolean;
};

type TileDescription = {
  tiles: string[];
  maxzoom: number;
  attribution: string;
};

const tilesUrl = 'https://tiles.openfreemap.org/planet';
const tileFailuresAllowed = 3;

export const areaOf = (points: readonly Point[]): Area => {
  const lats = points.map(({ lat }) => lat);
  const lngs = points.map(({ lng }) => lng);
  return [
    Math.min(...lngs),
    Math.min(...lats),
    Math.max(...lngs),
    Math.max(...lats),
  ];
};

/** The city and its camera. What happens in it belongs to the scenes. */
export class CityMap {
  readonly #map: MapLibreMap;
  readonly #options: CityOptions;
  readonly #stop = new AbortController();
  #tileFailures = 0;
  #base: BaseMap = 'loading';

  constructor(options: CityOptions) {
    this.#options = options;
    this.#map = new MapLibreMap({
      container: options.container,
      style: baseStyle,
      bounds: options.area as LngLatBoundsLike,
      fitBoundsOptions: { padding: this.#padding, maxZoom: 15 },
      minZoom: 9,
      maxZoom: 17,
      attributionControl: { compact: false },
      dragRotate: false,
      pitchWithRotate: false,
      touchPitch: false,
      fadeDuration: 0,
      locale: { 'Map.Title': options.title },
    });
    this.#map.touchZoomRotate.disableRotation();
    this.#map.keyboard.disableRotation();
    this.#map.on('load', () => this.#start());
    this.#map.on('error', (event) => {
      // Without a listener MapLibre prints every failed tile.
      if ((event as { sourceId?: string }).sourceId === 'streets')
        this.#tileFailed();
      else console.error(event.error);
    });
  }

  get #padding() {
    const { clientWidth, clientHeight } = this.#options.container;
    const covered = this.#options.coveredBottom();
    const side = Math.max(
      Math.min(clientWidth, clientHeight - covered) * 0.07,
      20,
    );
    return {
      top: side + 10,
      left: side,
      right: side + 32,
      // The attribution, or the sheet that hides it.
      bottom: side + Math.max(24, covered + 14),
    };
  }

  #start(): void {
    const { onReady, onRender, onClick, onHover } = this.#options;
    onReady(this.#map.getCanvasContainer());
    this.#resize();
    this.#map.on('resize', () => this.#resize());
    // The map has just drawn itself, so both stay together while it moves.
    this.#map.on('render', onRender);
    this.#map.on('click', ({ point }) => onClick(point));
    this.#map.on('mousemove', ({ point }) => {
      this.#map.getCanvas().style.cursor = onHover(point) ? 'pointer' : '';
    });
    onRender();
    void this.#loadStreets();
  }

  #resize(): void {
    const { clientWidth, clientHeight } = this.#options.container;
    this.#options.onResize(clientWidth, clientHeight);
  }

  /** Adds the online streets on top of the bundled ones once they work. */
  async #loadStreets(): Promise<void> {
    this.#setBase('loading');
    this.#tileFailures = 0;
    const description = (await this.#describe()) ?? (await this.#describe());
    if (this.#stop.signal.aborted) return;
    if (!description) return this.#setBase('offline');
    this.#map.addSource('streets', {
      type: 'vector',
      tiles: description.tiles,
      maxzoom: description.maxzoom,
      attribution: description.attribution,
    });
    for (const layer of onlineLayers) this.#map.addLayer(layer);
    const loaded = () => {
      if (!this.#map.getSource('streets')) this.#map.off('sourcedata', loaded);
      else if (
        this.#map.isSourceLoaded('streets') &&
        this.#tileFailures < tileFailuresAllowed
      ) {
        this.#map.off('sourcedata', loaded);
        this.#showLocal(false);
        this.#setBase('online');
      }
    };
    this.#map.on('sourcedata', loaded);
  }

  /** Where the tiles are at the moment, or null if the server is silent. */
  async #describe(): Promise<TileDescription | null> {
    try {
      const response = await fetch(tilesUrl, {
        signal: AbortSignal.any([this.#stop.signal, AbortSignal.timeout(8000)]),
      });
      return response.ok ? ((await response.json()) as TileDescription) : null;
    } catch {
      return null;
    }
  }

  #tileFailed(): void {
    this.#tileFailures += 1;
    if (
      this.#tileFailures < tileFailuresAllowed ||
      !this.#map.getSource('streets')
    )
      return;
    // Holes in the map are worse than fewer streets, so go back completely.
    for (const { id } of onlineLayers) this.#map.removeLayer(id);
    this.#map.removeSource('streets');
    this.#showLocal(true);
    this.#setBase('offline');
  }

  #showLocal(visible: boolean): void {
    for (const { id } of localLayers)
      this.#map.setLayoutProperty(
        id,
        'visibility',
        visible ? 'visible' : 'none',
      );
  }

  #setBase(base: BaseMap): void {
    if (this.#base === base) return;
    this.#base = base;
    this.#options.onBase(base);
  }

  retryStreets(): void {
    if (this.#base === 'offline') void this.#loadStreets();
  }

  readonly project: Project = ({ lat, lng }) => this.#map.project([lng, lat]);

  get zoomLevel(): number {
    return this.#map.getZoom();
  }

  /** Whether every point lies on the uncovered part of the map. */
  shows(points: readonly Point[], margin = 36): boolean {
    const { clientWidth, clientHeight } = this.#options.container;
    return points.every((point) => {
      const { x, y } = this.project(point);
      return (
        x > margin &&
        y > margin &&
        x < clientWidth - margin &&
        y < clientHeight - this.#options.coveredBottom() - margin
      );
    });
  }

  fit(area: Area, maxZoom: number): void {
    const { top, left, right, bottom } = this.#padding;
    this.#map.fitBounds(area as LngLatBoundsLike, {
      padding: {
        top: top + 16,
        left: left + 16,
        right: right + 16,
        bottom: bottom + 16,
      },
      maxZoom,
      duration: this.#options.reducedMotion ? 0 : 650,
      linear: true,
    });
  }

  /** Comes close enough to tell markers on nearly one spot apart. */
  approach({ lat, lng }: Point): void {
    this.#map.easeTo({
      center: [lng, lat],
      zoom: Math.min(this.zoomLevel + 2, 17),
      duration: this.#options.reducedMotion ? 0 : 450,
    });
  }

  zoom(direction: 1 | -1): void {
    this.#map.easeTo({
      zoom: this.zoomLevel + direction,
      duration: this.#options.reducedMotion ? 0 : 220,
    });
  }

  dispose(): void {
    this.#stop.abort();
    this.#map.remove();
  }
}
