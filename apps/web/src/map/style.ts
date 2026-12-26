import type {
  ExpressionSpecification,
  LayerSpecification,
  StyleSpecification,
} from 'maplibre-gl';
import basemapUrl from './basemap.json?url';

/** Quiet land, water and streets, so that markers carry the contrast. */
const land = '#0c0f14';
const water = '#101d29';
const green = '#0f1614';
const roads = { minor: '#171c24', mid: '#1f2630', major: '#2d3642' };
const rail = '#20262f';
const label = '#7f8a9a';
const halo = '#0b0e13';

export const mapFont = ['Geist Variable'];

const byZoom = (...stops: number[]): ExpressionSpecification =>
  [
    'interpolate',
    ['exponential', 1.5],
    ['zoom'],
    ...stops,
  ] as unknown as ExpressionSpecification;

const width = {
  minor: byZoom(12, 0.3, 14, 1.4, 17, 9),
  mid: byZoom(11, 0.6, 14, 2.6, 17, 14),
  major: byZoom(10, 0.9, 14, 4.2, 17, 20),
};

const roundLine = { 'line-cap': 'round', 'line-join': 'round' } as const;

const placeText = {
  'text-font': mapFont,
  'text-size': byZoom(11, 10, 15, 14),
  'text-max-width': 7,
  'text-letter-spacing': 0.03,
  'text-padding': 14,
} as const;

const placePaint = {
  'text-color': label,
  'text-halo-color': halo,
  'text-halo-width': 1.4,
} as const;

/** Real OpenStreetMap geometry that ships with the page. */
export const localLayers: LayerSpecification[] = [
  ...(
    [
      ['park', green],
      ['water', water],
    ] as const
  ).map(([kind, color]): LayerSpecification => ({
    id: `local-${kind}`,
    type: 'fill',
    source: 'local',
    filter: ['==', ['get', 'kind'], kind],
    paint: { 'fill-color': color },
  })),
  {
    id: 'local-rail',
    type: 'line',
    source: 'local',
    filter: ['==', ['get', 'kind'], 'rail'],
    paint: { 'line-color': rail, 'line-width': 1 },
  },
  ...(['mid', 'major'] as const).map((kind): LayerSpecification => ({
    id: `local-${kind}`,
    type: 'line',
    source: 'local',
    filter: ['==', ['get', 'kind'], kind],
    layout: roundLine,
    paint: { 'line-color': roads[kind], 'line-width': width[kind] },
  })),
  {
    id: 'local-place',
    type: 'symbol',
    source: 'local',
    filter: ['==', ['get', 'kind'], 'place'],
    layout: {
      ...placeText,
      'text-field': ['get', 'name'],
      'symbol-sort-key': ['get', 'rank'],
    },
    paint: placePaint,
  },
];

const streets = (
  kind: keyof typeof roads,
  classes: string[],
  minzoom: number,
): LayerSpecification => ({
  id: `streets-${kind}`,
  type: 'line',
  source: 'streets',
  'source-layer': 'transportation',
  minzoom,
  filter: [
    'all',
    ['==', ['geometry-type'], 'LineString'],
    ['in', ['get', 'class'], ['literal', classes]],
  ],
  layout: roundLine,
  paint: { 'line-color': roads[kind], 'line-width': width[kind] },
});

const englishName: ExpressionSpecification = [
  'coalesce',
  ['get', 'name:en'],
  ['get', 'name:latin'],
  ['get', 'name'],
];

/** The same picture from OpenFreeMap tiles in the OpenMapTiles schema. */
export const onlineLayers: LayerSpecification[] = [
  {
    id: 'streets-green',
    type: 'fill',
    source: 'streets',
    'source-layer': 'landcover',
    filter: ['in', ['get', 'class'], ['literal', ['grass', 'wood']]],
    paint: { 'fill-color': green },
  },
  {
    id: 'streets-park',
    type: 'fill',
    source: 'streets',
    'source-layer': 'park',
    paint: { 'fill-color': green },
  },
  {
    id: 'streets-water',
    type: 'fill',
    source: 'streets',
    'source-layer': 'water',
    paint: { 'fill-color': water },
  },
  {
    id: 'streets-building',
    type: 'fill',
    source: 'streets',
    'source-layer': 'building',
    minzoom: 14,
    paint: {
      'fill-color': '#12161d',
      'fill-opacity': ['interpolate', ['linear'], ['zoom'], 14, 0, 15, 1],
    },
  },
  {
    id: 'streets-rail',
    type: 'line',
    source: 'streets',
    'source-layer': 'transportation',
    filter: ['==', ['get', 'class'], 'rail'],
    paint: { 'line-color': rail, 'line-width': 1 },
  },
  streets('minor', ['minor', 'service'], 12.5),
  streets('mid', ['secondary', 'tertiary'], 10),
  streets('major', ['motorway', 'trunk', 'primary'], 7),
  {
    id: 'streets-road-name',
    type: 'symbol',
    source: 'streets',
    'source-layer': 'transportation_name',
    minzoom: 13.5,
    layout: {
      'symbol-placement': 'line',
      'symbol-spacing': 420,
      'text-field': englishName,
      'text-font': mapFont,
      'text-size': 10.5,
    },
    paint: {
      'text-color': '#667081',
      'text-halo-color': halo,
      'text-halo-width': 1.4,
    },
  },
  {
    id: 'streets-water-name',
    type: 'symbol',
    source: 'streets',
    'source-layer': 'waterway',
    minzoom: 11,
    filter: ['==', ['get', 'class'], 'river'],
    layout: {
      'symbol-placement': 'line',
      'symbol-spacing': 600,
      'text-field': englishName,
      'text-font': mapFont,
      'text-size': 11,
      'text-letter-spacing': 0.12,
    },
    paint: { 'text-color': '#4d7391' },
  },
  {
    id: 'streets-place',
    type: 'symbol',
    source: 'streets',
    'source-layer': 'place',
    filter: [
      'in',
      ['get', 'class'],
      ['literal', ['city', 'town', 'village', 'suburb', 'quarter']],
    ],
    layout: {
      ...placeText,
      'text-field': englishName,
      'symbol-sort-key': ['get', 'rank'],
    },
    paint: placePaint,
  },
];

export const baseStyle: StyleSpecification = {
  version: 8,
  sources: {
    local: {
      type: 'geojson',
      data: basemapUrl,
      attribution:
        '<a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">© OpenStreetMap contributors</a>',
    },
  },
  layers: [
    { id: 'land', type: 'background', paint: { 'background-color': land } },
    ...localLayers,
  ],
};
