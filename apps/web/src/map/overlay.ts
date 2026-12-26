import type { Point } from '../replay/types.ts';
import type { Palette, Sprite, Sprites } from './icons.ts';
import type { MovingScene, PlaceScene, RiderMarker } from './scene.ts';

type Spot = { x: number; y: number };
export type Project = (point: Point) => Spot;

/** Names of all riders appear once there is room for them. */
const namesFromZoom = 13.6;
const badgeOffset = 12;

/**
 * Paints everything the recording adds on a canvas above the map. The city
 * below is repainted only when the camera moves. Moving the same markers as map
 * layers made MapLibre place every street label again for each step.
 */
export class Overlay {
  readonly #canvas = document.createElement('canvas');
  readonly #context = this.#canvas.getContext('2d')!;
  readonly #palette: Palette;
  readonly #sprites: Sprites;
  readonly #font: string;
  #width = 0;
  #height = 0;

  constructor(
    container: HTMLElement,
    palette: Palette,
    sprites: Sprites,
    font: string,
  ) {
    this.#palette = palette;
    this.#sprites = sprites;
    this.#font = `"${font}", sans-serif`;
    this.#canvas.className = 'map-overlay';
    this.#canvas.setAttribute('aria-hidden', 'true');
    container.append(this.#canvas);
  }

  resize(width: number, height: number): void {
    const density = Math.min(window.devicePixelRatio || 1, 3);
    this.#width = width;
    this.#height = height;
    this.#canvas.width = Math.round(width * density);
    this.#canvas.height = Math.round(height * density);
    this.#context.setTransform(density, 0, 0, density, 0, 0);
  }

  paint(
    places: PlaceScene,
    moving: MovingScene,
    project: Project,
    zoom: number,
    focused: boolean,
  ): void {
    const context = this.#context;
    const sprites = this.#sprites;
    context.clearRect(0, 0, this.#width, this.#height);
    this.#legs(moving, project, focused);

    // What the selection does not involve steps back.
    context.globalAlpha = focused ? 0.3 : 1;
    for (const { at } of places.destinations)
      this.#draw(sprites.destination, project(at));
    const riders = moving.riders.map((rider) => ({
      rider,
      spot: project(rider.at),
    }));
    for (const { rider, spot } of riders)
      if (!rider.selected && !rider.working) this.#rider(rider, spot, focused);
    for (const { at } of places.restaurants)
      this.#draw(sprites.restaurant, project(at));
    for (const { rider, spot } of riders)
      if (!rider.selected && rider.working) this.#rider(rider, spot, focused);
    context.globalAlpha = 1;

    if (!focused)
      for (const { at, waiting } of places.restaurants)
        if (waiting) this.#badge(project(at), String(waiting));
    for (const { rider, spot } of riders)
      if (rider.selected) this.#rider(rider, spot, false);

    const stops = places.stops.map((stop) => ({
      stop,
      spot: project(stop.at),
    }));
    // The next stop is painted last, so it stays on top where two are close.
    for (const { stop, spot } of [...stops].reverse()) {
      const { kind, number } = stop;
      this.#draw(
        kind === 'delivered' || number
          ? sprites[kind]
          : sprites[`${kind}-plain`],
        spot,
      );
      if (stop.number)
        this.#text(stop.number, spot, { size: 12.5, color: 'canvas' });
    }
    for (const { stop, spot } of stops) {
      // Beside its own marker: above or below, a close stop could claim it.
      context.font = `600 11.5px ${this.#font}`;
      const room = this.#width - spot.x - 20;
      const left = context.measureText(stop.label).width > room;
      this.#text(
        stop.label,
        { x: spot.x + (left ? -17 : 17), y: spot.y },
        { size: 11.5, color: 'text', align: left ? 'right' : 'left' },
      );
    }
    for (const { rider, spot } of riders)
      if (rider.selected || (!focused && zoom >= namesFromZoom))
        this.#text(
          rider.alias,
          { x: spot.x, y: spot.y + (rider.selected ? 28 : 20) },
          { size: 11, color: 'text' },
        );
  }

  #legs({ legs }: MovingScene, project: Project, focused: boolean): void {
    const context = this.#context;
    const line = (width: number, color: string, dash: number[]) => {
      context.lineWidth = width;
      context.strokeStyle = color;
      context.setLineDash(dash);
      context.stroke();
    };
    context.lineCap = 'round';
    for (const { from, to, kind } of legs) {
      const [start, end] = [project(from), project(to)];
      context.beginPath();
      context.moveTo(start.x, start.y);
      context.lineTo(end.x, end.y);
      if (focused) {
        line(7, this.#palette.canvas, []);
        line(2.6, this.#palette[kind], [5, 7]);
      } else {
        context.globalAlpha = 0.65;
        line(1.6, this.#palette[kind], [0.5, 5]);
        context.globalAlpha = 1;
      }
    }
    context.setLineDash([]);
  }

  #rider(rider: RiderMarker, spot: Spot, dim: boolean): void {
    const ring = (radius: number, color: string, width: number) => {
      const context = this.#context;
      context.beginPath();
      context.arc(spot.x, spot.y, radius, 0, Math.PI * 2);
      context.globalAlpha = 0.12;
      context.fillStyle = color;
      context.fill();
      context.globalAlpha = 0.9;
      context.strokeStyle = color;
      context.lineWidth = width;
      context.stroke();
      context.globalAlpha = 1;
    };
    if (rider.shared && !dim) ring(14, this.#palette.tomato, 1.4);
    if (rider.selected) ring(19, this.#palette.text, 1.8);
    // Dimmed riders lose their colour too, or they would blend into mud.
    const load = rider.working && !dim ? 'working' : 'idle';
    const motion = rider.at.moving ? 'moving' : 'still';
    this.#draw(
      this.#sprites[`rider-${load}-${motion}`],
      spot,
      rider.at.bearing ?? 0,
    );
  }

  #badge(spot: Spot, count: string): void {
    const context = this.#context;
    const at = { x: spot.x + badgeOffset, y: spot.y - badgeOffset };
    context.beginPath();
    context.arc(at.x, at.y, 9, 0, Math.PI * 2);
    context.fillStyle = this.#palette.canvas;
    context.fill();
    context.beginPath();
    context.arc(at.x, at.y, 7.5, 0, Math.PI * 2);
    context.fillStyle = this.#palette.pickup;
    context.fill();
    this.#text(count, at, { size: 10.5, color: 'canvas' });
  }

  #draw({ image, size }: Sprite, { x, y }: Spot, bearing = 0): void {
    const context = this.#context;
    if (!bearing) {
      context.drawImage(image, x - size / 2, y - size / 2, size, size);
      return;
    }
    context.save();
    context.translate(x, y);
    context.rotate((bearing * Math.PI) / 180);
    context.drawImage(image, -size / 2, -size / 2, size, size);
    context.restore();
  }

  #text(
    text: string,
    { x, y }: Spot,
    style: { size: number; color: 'canvas' | 'text'; align?: CanvasTextAlign },
  ): void {
    const context = this.#context;
    context.font = `600 ${style.size}px ${this.#font}`;
    context.textAlign = style.align ?? 'center';
    context.textBaseline = 'alphabetic';
    const baseline = y + style.size * 0.355;
    if (style.color === 'text') {
      context.lineJoin = 'round';
      context.lineWidth = 4;
      context.strokeStyle = this.#palette.canvas;
      context.strokeText(text, x, baseline);
    }
    context.fillStyle = this.#palette[style.color];
    context.fillText(text, x, baseline);
  }
}
