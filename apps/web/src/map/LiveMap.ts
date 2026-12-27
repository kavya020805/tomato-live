import type { Level, Point } from '../api/types.ts';
import { areaOf, CityMap, type BaseMap } from './CityMap.ts';
import { drawSprites, readPalette } from './icons.ts';
import {
  around,
  placeLabels,
  separate,
  type Label,
  type Spot,
} from './layout.ts';
import { Painter, type Project } from './painter.ts';
import { mapFont } from './style.ts';

export type LiveScene = {
  places: {
    key: string;
    kind: 'restaurant' | 'customer' | 'delivered';
    at: Point;
    label: string;
  }[];
  rider: { at: Point; label: string; stale: boolean; busy: boolean } | null;
  legs: { from: Point | 'rider'; to: Point; kind: 'pickup' | 'delivery' }[];
  zones: {
    id: string;
    level: Level;
    polygon: Point[];
    center: Point;
    label: string;
    selected: boolean;
  }[];
};

export const emptyScene: LiveScene = {
  places: [],
  rider: null,
  legs: [],
  zones: [],
};

const levelLook: Record<Level, { color: string; fill: number }> = {
  NORMAL: { color: 'muted', fill: 0.1 },
  ELEVATED: { color: 'delivery', fill: 0.16 },
  HIGH: { color: 'pickup', fill: 0.2 },
  CRITICAL: { color: 'tomato', fill: 0.26 },
};

/** Paints confirmed live evidence, in the same hand as the recording. */
class LiveOverlay extends Painter {
  paint(
    scene: LiveScene,
    rider: { at: Point; bearing: number | null } | null,
    project: Project,
  ): void {
    this.clear();
    for (const zone of scene.zones) this.#zone(zone, project);
    for (const { from, to, kind } of scene.legs) {
      const start = from === 'rider' ? rider?.at : from;
      if (start)
        this.leg(project(start), project(to), this.palette[kind], 'strong');
    }
    const bodies = scene.places.map((place) => ({
      ...place,
      ...project(place.at),
      radius: 12,
      fixed: true,
    }));
    const riderSpot = rider && project(rider.at);
    const spots = separate([
      ...bodies,
      ...(riderSpot ? [{ key: 'rider', ...riderSpot, radius: 11 }] : []),
    ]);
    const { sprites } = this;
    for (const body of bodies)
      this.draw(
        body.kind === 'restaurant'
          ? sprites['pickup-plain']
          : body.kind === 'delivered'
            ? sprites.delivered
            : sprites['delivery-plain'],
        body,
      );
    const labels: Label[] = [];
    const name = (key: string, text: string, at: Spot, gap: number) =>
      labels.push({
        key,
        text,
        at,
        gap,
        size: 12,
        width: this.measure(text, 12),
        required: true,
      });
    if (rider && riderSpot && scene.rider) {
      const spot = spots.get('rider')!;
      const { stale, busy, label } = scene.rider;
      this.leader(riderSpot, spot);
      if (!stale) this.ring(spot, 17, this.palette.tomato, 1.4);
      this.draw(
        sprites[
          `rider-${busy && !stale ? 'working' : 'idle'}-${rider.bearing === null ? 'still' : 'moving'}`
        ],
        spot,
        rider.bearing ?? 0,
      );
      name('rider', label, spot, 21);
    }
    for (const body of bodies) name(body.key, body.label, body, 17);
    for (const zone of scene.zones)
      labels.push({
        key: zone.id,
        text: zone.label,
        area: true,
        at: project(zone.center),
        gap: 4,
        size: 12,
        width: this.measure(zone.label, 12),
        required: zone.selected,
      });
    const obstacles = [
      ...bodies.map((body) => around(body, 13)),
      ...(riderSpot ? [around(spots.get('rider')!, 17)] : []),
    ];
    for (const label of placeLabels(labels, obstacles, this.screen))
      this.label(label);
  }

  #zone(zone: LiveScene['zones'][number], project: Project): void {
    if (zone.polygon.length < 3) return;
    const { context } = this;
    const { color, fill } = levelLook[zone.level];
    const stroke = this.palette[color as 'muted'];
    context.beginPath();
    for (const [i, point] of zone.polygon.entries()) {
      const { x, y } = project(point);
      if (i) context.lineTo(x, y);
      else context.moveTo(x, y);
    }
    context.closePath();
    context.fillStyle = stroke;
    context.globalAlpha = fill;
    context.fill();
    context.globalAlpha = zone.selected ? 1 : 0.7;
    context.strokeStyle = zone.selected ? this.palette.text : stroke;
    context.lineWidth = zone.selected ? 2.2 : 1.3;
    context.stroke();
    context.globalAlpha = 1;
  }
}

type Options = {
  container: HTMLElement;
  title: string;
  home: Point[];
  reducedMotion: boolean;
  coveredBottom: () => number;
  onReady: () => void;
  onBase: (base: BaseMap) => void;
  onZone: (id: string | null) => void;
};

const glideMs = 900;

const inside = (spot: Spot, corners: Spot[]) => {
  let odd = false;
  for (let i = 0, j = corners.length - 1; i < corners.length; j = i, i += 1) {
    const a = corners[i]!;
    const b = corners[j]!;
    if (
      a.y > spot.y !== b.y > spot.y &&
      spot.x < ((b.x - a.x) * (spot.y - a.y)) / (b.y - a.y) + a.x
    )
      odd = !odd;
  }
  return odd;
};

/** One city map for the demonstration and for operations. */
export class LiveMap {
  readonly #city: CityMap;
  readonly #options: Options;
  #overlay: LiveOverlay | null = null;
  #scene: LiveScene = emptyScene;
  #home: Point[];
  /** The marker glides to a new position, and never past a confirmed one. */
  #glide: { from: Point; to: Point; since: number } | null = null;
  #frame = 0;

  constructor(options: Options) {
    this.#options = options;
    this.#home = options.home;
    this.#city = new CityMap({
      container: options.container,
      title: options.title,
      area: areaOf(options.home),
      reducedMotion: options.reducedMotion,
      coveredBottom: options.coveredBottom,
      onReady: (above) => {
        const palette = readPalette();
        this.#overlay = new LiveOverlay(
          above,
          palette,
          drawSprites(palette),
          mapFont[0]!,
        );
        options.onReady();
      },
      onBase: options.onBase,
      onResize: (width, height) => this.#overlay?.resize(width, height),
      onRender: () => this.#paint(),
      onClick: (spot) => options.onZone(this.#zoneAt(spot)),
      onHover: (spot) => this.#zoneAt(spot) !== null,
    });
  }

  #zoneAt(spot: Spot): string | null {
    const zone = this.#scene.zones.find(({ polygon }) =>
      inside(spot, polygon.map(this.#city.project)),
    );
    return zone?.id ?? null;
  }

  show(scene: LiveScene): void {
    const to = scene.rider?.at ?? null;
    const last = this.#glide;
    if (!to) this.#glide = null;
    else if (!last || last.to.lat !== to.lat || last.to.lng !== to.lng)
      this.#glide = {
        from: this.#riderNow()?.at ?? to,
        to,
        since: performance.now(),
      };
    this.#scene = scene;
    this.#paint();
  }

  #riderNow(): { at: Point; bearing: number | null } | null {
    if (!this.#glide) return null;
    const { from, to, since } = this.#glide;
    const share = this.#options.reducedMotion
      ? 1
      : Math.min(1, (performance.now() - since) / glideMs);
    const north = to.lat - from.lat;
    const east = (to.lng - from.lng) * Math.cos((to.lat * Math.PI) / 180);
    const still = Math.hypot(north, east) < 1e-6;
    return {
      at: {
        lat: from.lat + (to.lat - from.lat) * share,
        lng: from.lng + (to.lng - from.lng) * share,
      },
      bearing: still ? null : (Math.atan2(east, north) * 180) / Math.PI,
    };
  }

  #paint(): void {
    cancelAnimationFrame(this.#frame);
    this.#overlay?.paint(this.#scene, this.#riderNow(), this.#city.project);
    if (
      this.#glide &&
      !this.#options.reducedMotion &&
      performance.now() - this.#glide.since < glideMs
    )
      this.#frame = requestAnimationFrame(() => this.#paint());
  }

  setHome(points: Point[]): void {
    this.#home = points;
  }

  fitAll(): void {
    if (this.#home.length) this.#city.fit(areaOf(this.#home), 15.4);
  }

  zoom(direction: 1 | -1): void {
    this.#city.zoom(direction);
  }

  retryStreets(): void {
    this.#city.retryStreets();
  }

  dispose(): void {
    cancelAnimationFrame(this.#frame);
    this.#city.dispose();
  }
}
