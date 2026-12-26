/**
 * DMI DKSS depth layers are explicit parameter names, not an EDR z-axis.
 * dkss_idw has exact 5 m and 10 m. dkss_nsbs does not: 4 m maps to 5 m and
 * 9 m maps to 10 m. Bottom is the deepest valid (u, v, temperature) on a
 * documented ladder, including the surface as 0 m.
 */

import { DKSS_IDW_COLLECTION, DKSS_NSBS_COLLECTION } from '../config';

export const DIVE_DEPTH_LEVELS = ['surface', '5m', '10m', 'bottom'] as const;

export type DiveDepthLevel = (typeof DIVE_DEPTH_LEVELS)[number];

export const DIVE_FORMAT_VERSION = '1';

export const DIVE_KIND = 'dive';

/** AC-28 sailing-day budget, bytes. */
export const AC28_SAILING_DAY_BYTES = 10_485_760;

/**
 * DMI rejects a cube when model steps times parameters exceeds 1000.
 * A 48 h hourly window is 49 steps, so 21 parameters already return 413.
 * Twelve-hour windows keep a full dive parameter set under that limit and
 * keep each response near 50 MB.
 */
export const DIVE_CUBE_WINDOW_HOURS = 12;

export const WATER_TEMP_MIN_C = -3;
export const WATER_TEMP_MAX_C = 40;

/**
 * Inclusive plausibility bound for DKSS current components and speed, m/s.
 * Fill values and sentinels above this become missing, like water-temperature outliers.
 */
export const CURRENT_SPEED_MAX_MS = 10;

/**
 * Inner Danish waters. Includes the exact 5 m and 10 m layers plus enough
 * intermediate and deep rungs to pick a bottom without fetching all 52 layers.
 */
export const IDW_BOTTOM_LADDER_M = [1, 3, 5, 8, 10, 14, 20, 25, 31, 41, 55, 75] as const;

/**
 * North Sea, Skagerrak and Baltic. The shallowest published layer is 4 m.
 * 4 m and 9 m also serve the packed 5 m and 10 m levels.
 */
export const NSBS_BOTTOM_LADDER_M = [4, 9, 15, 21, 31, 41, 55, 75, 113, 225, 525] as const;

export type DiveCollection = typeof DKSS_IDW_COLLECTION | typeof DKSS_NSBS_COLLECTION;

export type LayerParameters = {
  depthM: number;
  u: string;
  v: string;
  temp: string;
};

export type NamedDepthMapping = {
  surface: LayerParameters;
  '5m': LayerParameters & { packedDepthM: 5 };
  '10m': LayerParameters & { packedDepthM: 10 };
};

export function layerParameters(depthM: number): LayerParameters {
  if (depthM === 0) {
    return {
      depthM: 0,
      u: 'current-u',
      v: 'current-v',
      temp: 'water-temperature',
    };
  }
  return {
    depthM,
    u: `current-${depthM}m-u`,
    v: `current-${depthM}m-v`,
    temp: `water-temperature-${depthM}m`,
  };
}

export function diveCollectionOf(model: string): DiveCollection {
  return model === DKSS_IDW_COLLECTION ? DKSS_IDW_COLLECTION : DKSS_NSBS_COLLECTION;
}

export function namedDepthMapping(collection: string): NamedDepthMapping {
  const five = collection === DKSS_IDW_COLLECTION ? 5 : 4;
  const ten = collection === DKSS_IDW_COLLECTION ? 10 : 9;
  return {
    surface: layerParameters(0),
    '5m': { ...layerParameters(five), packedDepthM: 5 },
    '10m': { ...layerParameters(ten), packedDepthM: 10 },
  };
}

export function bottomLadderM(collection: string): readonly number[] {
  return collection === DKSS_IDW_COLLECTION ? IDW_BOTTOM_LADDER_M : NSBS_BOTTOM_LADDER_M;
}

/** Surface first, then the collection ladder from shallow to deep. */
export function bottomLayers(collection: string): LayerParameters[] {
  return [layerParameters(0), ...bottomLadderM(collection).map((depthM) => layerParameters(depthM))];
}

export function diveCubeParameters(collection: string): string[] {
  const names = new Set<string>();
  const named = namedDepthMapping(collection);
  for (const layer of [named.surface, named['5m'], named['10m'], ...bottomLayers(collection)]) {
    names.add(layer.u);
    names.add(layer.v);
    names.add(layer.temp);
  }
  return [...names];
}

export function diveCubeParameterName(collection: string): string {
  return diveCubeParameters(collection).join(',');
}

function slabHasValues(slab: readonly (readonly (readonly (number | null)[])[])[] | undefined): boolean {
  return Boolean(slab && slab.length > 0 && slab.some((time) => time.length > 0 && time.some((row) => row.length > 0)));
}

/**
 * A HTTP 200 dive cube must contain every expected depth parameter with a
 * non-empty values grid. All-null land cells are valid. Missing keys, empty
 * ranges, or empty value arrays are not, and must not replace a previous tile.
 */
export function assertDiveCoverage(
  grid: { times: readonly string[]; xs: readonly number[]; ys: readonly number[]; parameters: Record<string, (number | null)[][][]> },
  collection: string,
): void {
  if (grid.times.length === 0 || grid.xs.length === 0 || grid.ys.length === 0) {
    throw new Error(`Dive coverage for ${collection} has empty axes`);
  }
  const names = Object.keys(grid.parameters);
  if (names.length === 0) {
    throw new Error(`Dive coverage for ${collection} has empty ranges`);
  }
  const expected = diveCubeParameters(collection);
  const missing = expected.filter((name) => grid.parameters[name] === undefined);
  if (missing.length > 0) {
    throw new Error(`Dive coverage for ${collection} is missing parameters ${missing.join(', ')}`);
  }
  const empty = expected.filter((name) => !slabHasValues(grid.parameters[name]));
  if (empty.length > 0) {
    throw new Error(`Dive coverage for ${collection} has zero valid data points (${empty.join(', ')})`);
  }
}

export function mappingDocument(): {
  dkss_idw: ReturnType<typeof collectionMappingDocument>;
  dkss_nsbs: ReturnType<typeof collectionMappingDocument>;
} {
  return {
    dkss_idw: collectionMappingDocument(DKSS_IDW_COLLECTION),
    dkss_nsbs: collectionMappingDocument(DKSS_NSBS_COLLECTION),
  };
}

function collectionMappingDocument(collection: DiveCollection) {
  const named = namedDepthMapping(collection);
  return {
    surface: { packedDepthM: 0, sourceDepthM: 0, parameters: named.surface },
    '5m': {
      packedDepthM: 5,
      sourceDepthM: named['5m'].depthM,
      parameters: { u: named['5m'].u, v: named['5m'].v, temp: named['5m'].temp },
    },
    '10m': {
      packedDepthM: 10,
      sourceDepthM: named['10m'].depthM,
      parameters: { u: named['10m'].u, v: named['10m'].v, temp: named['10m'].temp },
    },
    bottom: {
      selection: 'deepest-valid-u-v-temp',
      surfaceDepthM: 0,
      ladderM: [...bottomLadderM(collection)],
    },
  };
}

export function splitForecastWindow(
  start: Date,
  end: Date,
  hours = DIVE_CUBE_WINDOW_HOURS,
): { start: Date; end: Date }[] {
  const span = hours * 60 * 60 * 1000;
  const chunks: { start: Date; end: Date }[] = [];
  let cursor = start.getTime();
  const stop = end.getTime();
  while (cursor < stop) {
    const next = Math.min(stop, cursor + span);
    chunks.push({ start: new Date(cursor), end: new Date(next) });
    cursor = next;
  }
  return chunks;
}
