/**
 * Writes the small offline map that the client shows before the online tiles
 * arrive and whenever they cannot be reached.
 *
 *   node apps/web/scripts/extract-basemap.ts
 *
 * The area comes from the bounds of the checked-in recording plus a margin. The
 * geometry is real OpenStreetMap data (ODbL) read from OpenFreeMap vector tiles,
 * whose terms allow small offline extracts: at most 3,000 tiles and four
 * parallel requests. This needs a few dozen tiles and never runs in a build.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { VectorTile } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';

const zoom = 14;
const margin = 0.024;
const root = new URL('../../../', import.meta.url);
const output = new URL('../src/map/basemap.json', import.meta.url);

type Position = [number, number];
type Feature = {
  type: 'Feature';
  properties: Record<string, string | number>;
  geometry: { type: string; coordinates: unknown };
};

const roadClasses: Record<string, string> = {
  motorway: 'major',
  trunk: 'major',
  primary: 'major',
  secondary: 'mid',
  tertiary: 'mid',
  rail: 'rail',
};

async function get(url: string): Promise<Response> {
  let failure: unknown;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(15_000),
      });
      if (response.ok) return response;
      failure = new Error(`HTTP ${response.status}`);
    } catch (error) {
      failure = error;
    }
  }
  throw new Error(`Could not read ${url}`, { cause: failure });
}

const tileX = (lng: number) => Math.floor(((lng + 180) / 360) * 2 ** zoom);
const tileY = (lat: number) => {
  const angle = (lat * Math.PI) / 180;
  return Math.floor(
    ((1 - Math.asinh(Math.tan(angle)) / Math.PI) / 2) * 2 ** zoom,
  );
};

const round = (value: number) => Math.round(value * 1e5) / 1e5;

/** Rounds to about one metre and removes points closer than about eight. */
function thin(line: Position[]): Position[] {
  const kept: Position[] = [];
  for (const [index, point] of line.entries()) {
    const next: Position = [round(point[0]), round(point[1])];
    const last = kept.at(-1);
    const end = index === line.length - 1;
    if (
      last &&
      !end &&
      Math.hypot(next[0] - last[0], next[1] - last[1]) < 0.00008
    )
      continue;
    if (last && last[0] === next[0] && last[1] === next[1]) continue;
    kept.push(next);
  }
  return kept;
}

const { bounds } = JSON.parse(
  await readFile(new URL('docs/replay/demo.json', root), 'utf8'),
) as {
  bounds: Record<'south_west' | 'north_east', { lat: number; lng: number }>;
};
const west = tileX(bounds.south_west.lng - margin);
const east = tileX(bounds.north_east.lng + margin);
const north = tileY(bounds.north_east.lat + margin);
const south = tileY(bounds.south_west.lat - margin);

const description = (await (
  await get('https://tiles.openfreemap.org/planet')
).json()) as { tiles: [string] };
const wanted: Position[] = [];
for (let x = west; x <= east; x += 1)
  for (let y = north; y <= south; y += 1) wanted.push([x, y]);
if (wanted.length > 100) throw new Error('The area is larger than intended');

const lines = new Map<string, Position[][]>();
const areas = new Map<string, Position[][][]>();
const places = new Map<string, Feature>();

async function read([x, y]: Position) {
  const url = description.tiles[0]
    .replace('{z}', String(zoom))
    .replace('{x}', String(x))
    .replace('{y}', String(y));
  const bytes = await (await get(url)).arrayBuffer();
  const tile = new VectorTile(new PbfReader(new Uint8Array(bytes)));
  const each = (
    name: string,
    use: (
      geometry: { type: string; coordinates: never },
      properties: Record<string, unknown>,
    ) => void,
  ) => {
    const layer = tile.layers[name];
    for (let i = 0; layer && i < layer.length; i += 1) {
      const feature = layer.feature(i).toGeoJSON(x, y, zoom);
      use(feature.geometry as never, feature.properties ?? {});
    }
  };
  const addLines = (
    kind: string,
    geometry: { type: string; coordinates: never },
  ) => {
    const parts = (
      geometry.type === 'LineString'
        ? [geometry.coordinates]
        : geometry.type === 'MultiLineString'
          ? geometry.coordinates
          : []
    ) as Position[][];
    const list = lines.get(kind) ?? [];
    for (const part of parts) {
      const thinned = thin(part);
      if (thinned.length > 1) list.push(thinned);
    }
    lines.set(kind, list);
  };
  const addAreas = (
    kind: string,
    geometry: { type: string; coordinates: never },
  ) => {
    const parts = (
      geometry.type === 'Polygon'
        ? [geometry.coordinates]
        : geometry.type === 'MultiPolygon'
          ? geometry.coordinates
          : []
    ) as Position[][][];
    const list = areas.get(kind) ?? [];
    for (const part of parts) {
      const rings = part.map(thin).filter((ring) => ring.length > 3);
      if (rings.length) list.push(rings);
    }
    areas.set(kind, list);
  };
  each('transportation', (geometry, properties) => {
    const kind = roadClasses[String(properties['class'])];
    if (kind) addLines(kind, geometry);
  });
  each('water', (geometry) => addAreas('water', geometry));
  each('park', (geometry) => addAreas('park', geometry));
  each('landcover', (geometry, properties) => {
    if (['grass', 'wood'].includes(String(properties['class'])))
      addAreas('park', geometry);
  });
  each('place', (geometry, properties) => {
    const name = properties['name:en'] ?? properties['name:latin'];
    if (geometry.type !== 'Point' || typeof name !== 'string') return;
    const [lng, lat] = geometry.coordinates as Position;
    places.set(`${name}:${String(properties['class'])}`, {
      type: 'Feature',
      properties: {
        kind: 'place',
        class: String(properties['class']),
        rank: Number(properties['rank'] ?? 99),
        name,
      },
      geometry: { type: 'Point', coordinates: [round(lng), round(lat)] },
    });
  });
}

const queue = [...wanted];
await Promise.all(
  Array.from({ length: 4 }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) await read(next);
  }),
);

const features: Feature[] = [
  ...[...areas].map(([kind, coordinates]) => ({
    type: 'Feature' as const,
    properties: { kind },
    geometry: { type: 'MultiPolygon', coordinates },
  })),
  ...[...lines].map(([kind, coordinates]) => ({
    type: 'Feature' as const,
    properties: { kind },
    geometry: { type: 'MultiLineString', coordinates },
  })),
  ...places.values(),
].sort((a, b) =>
  JSON.stringify(a.properties).localeCompare(JSON.stringify(b.properties)),
);
const text = JSON.stringify({
  type: 'FeatureCollection',
  attribution: 'OpenFreeMap, OpenMapTiles, OpenStreetMap contributors (ODbL)',
  features,
});
await writeFile(output, `${text}\n`);
console.log(
  `${wanted.length} tiles, ${(text.length / 1024).toFixed(0)} KiB, ` +
    `${places.size} places, ${[...lines].map(([k, v]) => `${k} ${v.length}`).join(', ')}`,
);
