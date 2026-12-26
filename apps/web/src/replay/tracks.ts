import type { Point, ReplayDocument } from './types.ts';
import { countUpTo } from './search.ts';

export type Track = {
  times: Float64Array;
  lats: Float64Array;
  lngs: Float64Array;
  start: Point;
};

export type RiderPosition = Point & {
  /** Degrees clockwise from north, or null while the rider stands still. */
  bearing: number | null;
  moving: boolean;
  /** Time of the last report at or before this moment. */
  reportedAt: number | null;
};

/** Movement below this between two reports is treated as standing still. */
const stillMeters = 5;
/** A longer silence than this many intervals means the rider was waiting. */
const silentIntervals = 2.5;

const metersPerDegree = 111_320;

export function metersBetween(a: Point, b: Point): number {
  const width = Math.cos((((a.lat + b.lat) / 2) * Math.PI) / 180);
  return Math.hypot(b.lat - a.lat, (b.lng - a.lng) * width) * metersPerDegree;
}

export function bearingBetween(a: Point, b: Point): number {
  const width = Math.cos((((a.lat + b.lat) / 2) * Math.PI) / 180);
  const angle = Math.atan2((b.lng - a.lng) * width, b.lat - a.lat);
  return ((angle * 180) / Math.PI + 360) % 360;
}

export function buildTracks(document: ReplayDocument): Map<string, Track> {
  const reports = new Map<string, { t: number; point: Point }[]>(
    document.actors.riders.map(({ alias }) => [alias, []]),
  );
  for (const event of document.events)
    if (event.type === 'rider_moved')
      reports.get(event.rider)?.push({ t: event.t_ms, point: event.point });
  return new Map(
    document.actors.riders.map(({ alias, start }) => {
      const own = reports.get(alias) ?? [];
      return [
        alias,
        {
          times: Float64Array.from(own, ({ t }) => t),
          lats: Float64Array.from(own, ({ point }) => point.lat),
          lngs: Float64Array.from(own, ({ point }) => point.lng),
          start,
        },
      ];
    }),
  );
}

/**
 * Where a rider is drawn at a moment. Between two reports the position is a
 * straight interpolation for display. With `smooth` off it steps from report to
 * report. After a long silence the rider stays put and travels only during the
 * last interval before the next report, because a waiting rider sends nothing.
 */
export function positionAt(
  track: Track,
  time: number,
  interval: number,
  smooth = true,
): RiderPosition {
  const index = countUpTo(track.times, time) - 1;
  const at = (i: number): Point => ({
    lat: track.lats[i]!,
    lng: track.lngs[i]!,
  });
  if (index < 0)
    return { ...track.start, bearing: null, moving: false, reportedAt: null };
  const from = at(index);
  const reportedAt = track.times[index]!;
  const still = { ...from, bearing: null, moving: false, reportedAt };
  if (index + 1 >= track.times.length) return still;

  const to = at(index + 1);
  if (metersBetween(from, to) < stillMeters) return still;
  const arrival = track.times[index + 1]!;
  const silent = arrival - reportedAt > interval * silentIntervals;
  const departure = silent ? arrival - interval : reportedAt;
  if (time < departure) return still;
  const share = smooth ? (time - departure) / (arrival - departure) : 0;
  return {
    lat: from.lat + (to.lat - from.lat) * share,
    lng: from.lng + (to.lng - from.lng) * share,
    bearing: bearingBetween(from, to),
    moving: true,
    reportedAt,
  };
}
