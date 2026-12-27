import type { Coordinates } from '../identity/actors.ts';

const radius = 6371;
type Vector = [number, number, number];

const position = ([x, y, z]: Vector): Coordinates => ({
  lat: (Math.atan2(z, Math.hypot(x, y)) * 180) / Math.PI,
  lng: (Math.atan2(y, x) * 180) / Math.PI,
});

// A map polygon must stay in one piece across the antimeridian.
const beside = (lng: number, reference: number) =>
  lng - 360 * Math.round((lng - reference) / 360);

/**
 * Where a pressure cube meets the ground. The cube edges cross the sphere at
 * three to six points, which outline the zone. A cube that only grazes the
 * surface has no useful outline and returns an empty polygon.
 */
export function footprint(zoneId: string) {
  const cell = zoneId.split(':').map(Number) as Vector;
  const corners: Vector[] = [];
  for (const axis of [0, 1, 2] as const)
    for (const u of [0, 1])
      for (const v of [0, 1]) {
        const [i, j] = [(axis + 1) % 3, (axis + 2) % 3] as [number, number];
        const point: Vector = [...cell];
        point[i]! += u;
        point[j]! += v;
        const rest = radius ** 2 - point[i]! ** 2 - point[j]! ** 2;
        if (rest < 0) continue;
        for (const root of new Set([Math.sqrt(rest), -Math.sqrt(rest)])) {
          if (root < cell[axis] || root > cell[axis] + 1) continue;
          const corner: Vector = [...point];
          corner[axis] = root;
          // A surface point on a grid line belongs to more than one edge.
          const seen = corners.some((other) =>
            other.every((value, k) => Math.abs(value - corner[k]!) < 1e-9),
          );
          if (!seen) corners.push(corner);
        }
      }
  const sum = corners.reduce<Vector>(
    ([x, y, z], [a, b, c]) => [x + a, y + b, z + c],
    [0, 0, 0],
  );
  const middle: Vector =
    corners.length < 3 ? [cell[0] + 0.5, cell[1] + 0.5, cell[2] + 0.5] : sum;
  const center = position(middle);
  if (corners.length < 3) return { center, polygon: [] };
  // Order the corners around the centre in its own tangent plane.
  const phi = (center.lat * Math.PI) / 180;
  const theta = (center.lng * Math.PI) / 180;
  const angle = ([x, y, z]: Vector) =>
    Math.atan2(
      -Math.sin(phi) * Math.cos(theta) * x -
        Math.sin(phi) * Math.sin(theta) * y +
        Math.cos(phi) * z,
      -Math.sin(theta) * x + Math.cos(theta) * y,
    );
  const offset = (corner: Vector): Vector => [
    corner[0] - middle[0] / corners.length,
    corner[1] - middle[1] / corners.length,
    corner[2] - middle[2] / corners.length,
  ];
  const polygon = corners
    .map((corner) => ({ corner, turn: angle(offset(corner)) }))
    .sort((a, b) => a.turn - b.turn)
    .map(({ corner }) => {
      const { lat, lng } = position(corner);
      return { lat, lng: beside(lng, center.lng) };
    });
  return { center, polygon };
}
