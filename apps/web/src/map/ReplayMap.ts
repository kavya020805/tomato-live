import {
  Map as MapLibreMap,
  setWorkerUrl,
  type LngLatBoundsLike,
} from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import { focusOf, type Focus, type Selection } from '../replay/selection.ts';
import type { Player } from '../replay/player.ts';
import type { Point } from '../replay/types.ts';
import { drawSprites, readPalette } from './icons.ts';
import { Overlay, type Project } from './overlay.ts';
import {
  movingScene,
  Places,
  placeScene,
  type Layers,
  type PlaceScene,
  type RiderMarker,
} from './scene.ts';
import { baseStyle, localLayers, mapFont, onlineLayers } from './style.ts';

setWorkerUrl(workerUrl);

/**
 * `loading` shows the bundled map while tiles are on their way, `online` shows
 * the tiles, and `offline` means they failed and the bundled map stays.
 */
export type BaseMap = 'loading' | 'online' | 'offline';

type Options = {
  container: HTMLElement;
  player: Player;
  selection: Selection | null;
  layers: Layers;
  reducedMotion: boolean;
  /** Pixels at the bottom of the map that a sheet hides. */
  coveredBottom: () => number;
  onReady: () => void;
  onBase: (base: BaseMap) => void;
  onSelect: (selection: Selection | null) => void;
};

type TileDescription = {
  tiles: string[];
  maxzoom: number;
  attribution: string;
};

const tilesUrl = 'https://tiles.openfreemap.org/planet';
const tileFailuresAllowed = 3;
/** How far from its middle a marker still reacts. */
const reach = 18;

/** Owns the MapLibre instance. React only hands it state and commands. */
export class ReplayMap {
  readonly #map: MapLibreMap;
  readonly #options: Options;
  readonly #places: Places;
  readonly #stop = new AbortController();
  readonly #cleanup: (() => void)[] = [];
  #selection: Selection | null;
  #layers: Layers;
  #overlay: Overlay | null = null;
  #focus: Focus | null = null;
  #placeScene: PlaceScene = { restaurants: [], destinations: [], stops: [] };
  #riders: RiderMarker[] = [];
  #painted: { position: number; state: unknown } = {
    position: -1,
    state: null,
  };
  #tileFailures = 0;
  #base: BaseMap = 'loading';

  constructor(options: Options) {
    this.#options = options;
    this.#selection = options.selection;
    this.#layers = options.layers;
    this.#places = new Places(options.player.timeline);
    this.#map = new MapLibreMap({
      container: options.container,
      style: baseStyle,
      bounds: this.#bounds,
      fitBoundsOptions: { padding: this.#padding },
      minZoom: 9,
      maxZoom: 17,
      attributionControl: { compact: false },
      dragRotate: false,
      pitchWithRotate: false,
      touchPitch: false,
      fadeDuration: 0,
      locale: {
        'Map.Title':
          'Map of the recorded simulation. Orders and riders are also listed in the inspector.',
      },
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

  get #bounds(): LngLatBoundsLike {
    const { south_west: sw, north_east: ne } =
      this.#options.player.timeline.document.bounds;
    return [sw.lng, sw.lat, ne.lng, ne.lat];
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
    const palette = readPalette();
    this.#overlay = new Overlay(
      this.#map.getCanvasContainer(),
      palette,
      drawSprites(palette),
      mapFont[0]!,
    );
    this.#resize();
    this.#listen();
    this.#updatePlaces();
    this.#options.onReady();
    void this.#loadStreets();
  }

  #listen(): void {
    const { player, onSelect } = this.#options;
    this.#cleanup.push(
      player.subscribe(() => this.#updatePlaces()),
      player.onFrame(() => {
        const { state } = player.getSnapshot();
        const { position } = player;
        if (
          position !== this.#painted.position ||
          state !== this.#painted.state
        )
          this.#paint();
      }),
    );
    this.#map.on('resize', () => this.#resize());
    // The map has just drawn itself, so both stay together while it moves.
    this.#map.on('render', () => this.#paint());
    this.#map.on('click', ({ point }) => onSelect(this.#hit(point)));
    this.#map.on('mousemove', ({ point }) => {
      this.#map.getCanvas().style.cursor = this.#hit(point) ? 'pointer' : '';
    });
  }

  /** The closest marker, with riders first because they lie on top. */
  #hit(pointer: { x: number; y: number }): Selection | null {
    let best: Selection | null = null;
    let nearest = reach;
    const consider = (at: Point, bonus: number, selection: Selection) => {
      const { x, y } = this.#project(at);
      const distance = Math.hypot(x - pointer.x, y - pointer.y);
      if (distance > reach || distance - bonus >= nearest) return;
      nearest = distance - bonus;
      best = selection;
    };
    for (const { order, at } of this.#placeScene.destinations)
      consider(at, 0, { kind: 'order', id: order });
    for (const { order, at } of this.#placeScene.stops)
      consider(at, 2, { kind: 'order', id: order });
    for (const { alias, at } of this.#riders)
      consider(at, 4, { kind: 'rider', id: alias });
    return best;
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

  #project: Project = ({ lat, lng }) => this.#map.project([lng, lat]);

  #resize(): void {
    const { clientWidth, clientHeight } = this.#options.container;
    this.#overlay?.resize(clientWidth, clientHeight);
  }

  #updatePlaces(): void {
    const { state } = this.#options.player.getSnapshot();
    this.#focus = focusOf(this.#selection, state);
    this.#placeScene = placeScene(
      state,
      this.#focus,
      this.#places,
      this.#layers,
    );
    this.#paint();
  }

  #paint(): void {
    const { player, reducedMotion } = this.#options;
    const { state } = player.getSnapshot();
    const { position } = player;
    this.#painted = { position, state };
    const moving = movingScene(
      player.timeline,
      state,
      position,
      this.#focus,
      this.#places,
      this.#layers,
      !reducedMotion,
    );
    this.#riders = moving.riders;
    this.#overlay?.paint(
      this.#placeScene,
      moving,
      this.#project,
      this.#map.getZoom(),
      this.#focus !== null,
    );
  }

  select(selection: Selection | null): void {
    this.#selection = selection;
    this.#updatePlaces();
  }

  setLayers(layers: Layers): void {
    this.#layers = layers;
    this.#updatePlaces();
  }

  #focusPoints(): Point[] {
    const { player } = this.#options;
    const focus = this.#focus;
    if (!focus) return [];
    return [
      ...(focus.rider
        ? [player.timeline.positionOf(focus.rider, player.position)]
        : []),
      ...focus.stops.map((stop) => this.#places.of(stop)),
      ...focus.delivered.map((alias) => this.#places.destination.get(alias)!),
    ];
  }

  /**
   * Moves the camera only if part of the selection is out of view. A shared
   * route always gets a closer look, because its stops can lie side by side.
   */
  reveal(): void {
    if (this.#selection?.kind === 'batch') return this.centerSelection();
    const { clientWidth, clientHeight } = this.#options.container;
    const margin = 36;
    const visible = this.#focusPoints().every((point) => {
      const { x, y } = this.#project(point);
      return (
        x > margin &&
        y > margin &&
        x < clientWidth - margin &&
        y < clientHeight - this.#options.coveredBottom() - margin
      );
    });
    if (!visible) this.centerSelection();
  }

  centerSelection(): void {
    const points = this.#focusPoints();
    if (!points.length) return;
    const lats = points.map(({ lat }) => lat);
    const lngs = points.map(({ lng }) => lng);
    this.#fit(
      [
        Math.min(...lngs),
        Math.min(...lats),
        Math.max(...lngs),
        Math.max(...lats),
      ],
      14.6,
    );
  }

  fitAll(): void {
    this.#fit(this.#bounds, 17);
  }

  #fit(bounds: LngLatBoundsLike, maxZoom: number): void {
    const { top, left, right, bottom } = this.#padding;
    this.#map.fitBounds(bounds, {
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

  zoom(direction: 1 | -1): void {
    this.#map.easeTo({
      zoom: this.#map.getZoom() + direction,
      duration: this.#options.reducedMotion ? 0 : 220,
    });
  }

  dispose(): void {
    this.#stop.abort();
    for (const cleanup of this.#cleanup) cleanup();
    this.#map.remove();
  }
}
