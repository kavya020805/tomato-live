import { focusOf, type Focus, type Selection } from '../replay/selection.ts';
import type { Player } from '../replay/player.ts';
import type { Point } from '../replay/types.ts';
import { areaOf, CityMap, type Area, type BaseMap } from './CityMap.ts';
import { drawSprites, readPalette } from './icons.ts';
import type { Spot } from './layout.ts';
import { Overlay } from './overlay.ts';
import {
  movingScene,
  Places,
  placeScene,
  type Layers,
  type PlaceScene,
} from './scene.ts';
import { mapFont } from './style.ts';

type Options = {
  container: HTMLElement;
  player: Player;
  selection: Selection | null;
  layers: Layers;
  reducedMotion: boolean;
  coveredBottom: () => number;
  onReady: () => void;
  onBase: (base: BaseMap) => void;
  onSelect: (selection: Selection | null) => void;
};

/** How far from its middle a marker still reacts. */
const reach = 18;

/** Shows the recording in the city. React only hands it state and commands. */
export class ReplayMap {
  readonly #city: CityMap;
  readonly #options: Options;
  readonly #places: Places;
  readonly #cleanup: (() => void)[] = [];
  #selection: Selection | null;
  #layers: Layers;
  #overlay: Overlay | null = null;
  #focus: Focus | null = null;
  #placeScene: PlaceScene = { restaurants: [], destinations: [], stops: [] };
  #painted: { position: number; state: unknown } = {
    position: -1,
    state: null,
  };

  constructor(options: Options) {
    this.#options = options;
    this.#selection = options.selection;
    this.#layers = options.layers;
    this.#places = new Places(options.player.timeline);
    this.#city = new CityMap({
      container: options.container,
      title:
        'Map of the recorded simulation. Orders and riders are also listed in the inspector.',
      area: this.#area,
      reducedMotion: options.reducedMotion,
      coveredBottom: options.coveredBottom,
      onReady: (above) => this.#start(above),
      onBase: options.onBase,
      onResize: (width, height) => this.#overlay?.resize(width, height),
      onRender: () => this.#paint(),
      onClick: (spot) => {
        const hit = this.#hit(spot);
        if (hit && 'pile' in hit) this.#city.approach(hit.pile);
        else options.onSelect(hit);
      },
      onHover: (spot) => this.#hit(spot) !== null,
    });
  }

  get #area(): Area {
    const { south_west: sw, north_east: ne } =
      this.#options.player.timeline.document.bounds;
    return [sw.lng, sw.lat, ne.lng, ne.lat];
  }

  #start(above: HTMLElement): void {
    const palette = readPalette();
    this.#overlay = new Overlay(
      above,
      palette,
      drawSprites(palette),
      mapFont[0]!,
    );
    const { player } = this.#options;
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
    this.#updatePlaces();
    this.#options.onReady();
  }

  /** The closest marker where it was drawn, with riders first. */
  #hit(pointer: Spot): Selection | { pile: Point } | null {
    if (!this.#overlay) return null;
    let best: Selection | { pile: Point } | null = null;
    let nearest = reach;
    const consider = (
      { x, y }: Spot,
      bonus: number,
      target: Selection | { pile: Point },
    ) => {
      const distance = Math.hypot(x - pointer.x, y - pointer.y);
      if (distance > reach || distance - bonus >= nearest) return;
      nearest = distance - bonus;
      best = target;
    };
    const { riders, stops, piles } = this.#overlay.drawn;
    for (const { order, at } of this.#placeScene.destinations)
      consider(this.#city.project(at), 0, { kind: 'order', id: order });
    for (const { order, spot } of stops)
      consider(spot, 2, { kind: 'order', id: order });
    for (const { alias, spot } of riders)
      consider(spot, 4, { kind: 'rider', id: alias });
    for (const { at, spot } of piles) consider(spot, 4, { pile: at });
    return best;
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
    if (!this.#overlay) return;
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
    this.#overlay.paint(
      this.#placeScene,
      moving,
      this.#city.project,
      this.#city.zoomLevel,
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
    if (!this.#city.shows(this.#focusPoints())) this.centerSelection();
  }

  centerSelection(): void {
    const points = this.#focusPoints();
    if (points.length) this.#city.fit(areaOf(points), 14.6);
  }

  fitAll(): void {
    this.#city.fit(this.#area, 17);
  }

  zoom(direction: 1 | -1): void {
    this.#city.zoom(direction);
  }

  retryStreets(): void {
    this.#city.retryStreets();
  }

  dispose(): void {
    for (const cleanup of this.#cleanup) cleanup();
    this.#city.dispose();
  }
}
