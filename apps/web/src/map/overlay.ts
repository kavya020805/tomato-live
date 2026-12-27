import type { Point } from '../replay/types.ts';
import {
  around,
  pileUp,
  placeLabels,
  separate,
  type Label,
  type Spot,
} from './layout.ts';
import { Painter, type Project } from './painter.ts';
import type {
  MovingScene,
  PlaceScene,
  RiderMarker,
  StopMarker,
} from './scene.ts';

/** Names of all riders appear once there is room for them. */
const namesFromZoom = 13.6;
const badgeOffset = 12;

/** What lies where on the screen, for the pointer. */
export type Drawn = {
  riders: { alias: string; spot: Spot }[];
  stops: { order: string; spot: Spot }[];
  piles: { riders: number; at: Point; spot: Spot }[];
};

/**
 * Paints everything the recording adds on a canvas above the map. The city
 * below is repainted only when the camera moves. Moving the same markers as map
 * layers made MapLibre place every street label again for each step.
 */
export class Overlay extends Painter {
  drawn: Drawn = { riders: [], stops: [], piles: [] };

  paint(
    places: PlaceScene,
    moving: MovingScene,
    project: Project,
    zoom: number,
    focused: boolean,
  ): void {
    const { context, sprites } = this;
    this.clear();
    for (const { from, to, kind } of moving.legs)
      this.leg(
        project(from),
        project(to),
        this.palette[kind],
        focused ? 'strong' : 'faint',
      );

    const riders = moving.riders.map((rider) => ({
      rider,
      key: rider.alias,
      ...project(rider.at),
    }));
    const stops = places.stops.map((stop) => ({
      stop,
      key: `${stop.kind}:${stop.order}`,
      ...project(stop.at),
    }));
    // A crowd becomes one number. The selected rider never disappears in it.
    const piles = pileUp(riders.filter(({ rider }) => !rider.selected));
    const hidden = new Set(piles.flatMap(({ keys }) => keys));
    const shown = riders.filter(({ key }) => !hidden.has(key));
    const spots = separate([
      ...stops.map(({ key, x, y }) => ({ key, x, y, radius: 11.5 })),
      ...shown
        // Dimmed riders in the background may lie under the selection.
        .filter(({ rider }) => rider.selected || !focused)
        .map(({ rider, key, x, y }) => ({
          key,
          x,
          y,
          radius: rider.selected ? 13 : rider.working ? 9 : 7.5,
        })),
    ]);
    const spotOf = (body: Spot & { key: string }): Spot =>
      spots.get(body.key) ?? body;
    const byAlias = new Map(riders.map((entry) => [entry.key, entry]));
    this.drawn = {
      riders: shown.map((entry) => ({ alias: entry.key, spot: spotOf(entry) })),
      stops: stops.map((entry) => ({
        order: entry.stop.order,
        spot: spotOf(entry),
      })),
      piles: piles.map(({ keys, x, y }) => ({
        riders: keys.length,
        at: byAlias.get(keys[0]!)!.rider.at,
        spot: { x, y },
      })),
    };

    // What the selection does not involve steps back.
    context.globalAlpha = focused ? 0.3 : 1;
    for (const { at } of places.destinations)
      this.draw(sprites.destination, project(at));
    const others = shown.filter(({ rider }) => !rider.selected);
    for (const entry of others)
      if (!entry.rider.working)
        this.#rider(entry.rider, entry, spotOf(entry), focused);
    for (const { at } of places.restaurants)
      this.draw(sprites.restaurant, project(at));
    for (const entry of others)
      if (entry.rider.working)
        this.#rider(entry.rider, entry, spotOf(entry), focused);
    for (const { keys, x, y } of piles) {
      const working = keys.some((key) => byAlias.get(key)!.rider.working);
      this.count(
        { x, y },
        String(keys.length),
        11,
        working && !focused ? this.palette.tomato : this.palette.muted,
      );
    }
    context.globalAlpha = 1;

    if (!focused)
      for (const { at, waiting } of places.restaurants)
        if (waiting) {
          const { x, y } = project(at);
          this.count(
            { x: x + badgeOffset, y: y - badgeOffset },
            String(waiting),
            7.5,
            this.palette.pickup,
          );
        }

    for (const entry of stops) this.leader(entry, spotOf(entry));
    // The next stop is painted last, so it stays on top where two are close.
    for (const entry of [...stops].reverse())
      this.#stop(entry.stop, spotOf(entry));
    const selected = shown.find(({ rider }) => rider.selected);
    if (selected)
      this.#rider(selected.rider, selected, spotOf(selected), false);

    const labels: Label[] = [];
    const name = (
      key: string,
      text: string,
      at: Spot,
      gap: number,
      size: number,
      required: boolean,
    ) =>
      labels.push({
        key,
        text,
        at,
        gap,
        size,
        required,
        width: this.measure(text, size),
      });
    if (selected)
      name(selected.key, selected.key, spotOf(selected), 22, 12, true);
    for (const entry of stops)
      name(entry.key, entry.stop.label, spotOf(entry), 17, 11.5, true);
    if (!focused && zoom >= namesFromZoom)
      for (const entry of others)
        name(entry.key, entry.key, spotOf(entry), 13, 11, false);
    const obstacles = [
      ...stops.map((entry) => around(spotOf(entry), 12)),
      ...(focused ? (selected ? [selected] : []) : shown).map((entry) =>
        around(spotOf(entry), entry.rider.selected ? 19 : 8),
      ),
      ...(focused
        ? []
        : places.restaurants.map(({ at }) => around(project(at), 12))),
      ...piles.map((pile) => around(pile, 12)),
    ];
    for (const label of placeLabels(labels, obstacles, this.screen))
      this.label(label);
  }

  #stop({ kind, number }: StopMarker, spot: Spot): void {
    this.draw(
      kind === 'delivered' || number
        ? this.sprites[kind]
        : this.sprites[`${kind}-plain`],
      spot,
    );
    if (number) this.text(number, spot, { size: 12.5, color: 'canvas' });
  }

  #rider(rider: RiderMarker, place: Spot, spot: Spot, dim: boolean): void {
    this.leader(place, spot);
    if (rider.shared && !dim) this.ring(spot, 14, this.palette.tomato, 1.4);
    if (rider.selected) this.ring(spot, 19, this.palette.text, 1.8);
    // Dimmed riders lose their colour too, or they would blend into mud.
    const load = rider.working && !dim ? 'working' : 'idle';
    const motion = rider.at.moving ? 'moving' : 'still';
    this.draw(
      this.sprites[`rider-${load}-${motion}`],
      spot,
      rider.at.bearing ?? 0,
    );
  }
}
