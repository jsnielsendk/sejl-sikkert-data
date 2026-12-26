/**
 * Pack DKSS cubes into 10 by 10 dive grids. Current uses the same
 * oceanographic convention as the existing current tiles: speed in m/s and
 * direction toward, degrees true. Temperature is degrees Celsius.
 * The strongest current in each bin keeps the temperature and bottom depth
 * from that same native cell.
 */

import type { CoverageGrid } from '../app/coverage';
import { lambertInverse, normalizeDegrees } from '../app/lambert';
import { FORECAST_STEP_MS, VISIBLE_AXIS_MAX } from '../app/vectorGrid';
import type { Bbox } from '../config';
import {
  CURRENT_SPEED_MAX_MS,
  WATER_TEMP_MAX_C,
  WATER_TEMP_MIN_C,
  bottomLayers,
  namedDepthMapping,
  type DiveDepthLevel,
  type LayerParameters,
} from './mapping';

export type DiveCurrent = {
  directionDegrees: number;
  speed: number;
  unit: 'm/s';
};

export type DiveLevelSample = {
  current: DiveCurrent;
  waterTempC?: number;
  bottomDepthM?: number;
};

export type DiveCell = Partial<Record<DiveDepthLevel, DiveLevelSample>>;

export type DiveForecast = {
  regionId: string;
  providerId: string;
  model: string;
  modelRunAt: string;
  fetchedAt: string;
  expiresAt: string;
  license: string;
  licenseUrl: string;
  attribution: string;
  timeAxis: string[];
  depthLevels: readonly DiveDepthLevel[];
  geometry: {
    kind: 'grid';
    latitudes: number[];
    longitudes: number[];
    samples: DiveCell[][][];
  };
};

export type BottomPick = {
  depthM: number;
  u: number;
  v: number;
  tempC: number;
};

type NativeSample = {
  u: number;
  v: number;
  tempC: number | null;
  depthM: number;
};

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function waterTempC(value: unknown): number | null {
  const temp = finiteNumber(value);
  if (temp === null || temp < WATER_TEMP_MIN_C || temp > WATER_TEMP_MAX_C) {
    return null;
  }
  return temp;
}

/** Finite current component in [-CURRENT_SPEED_MAX_MS, CURRENT_SPEED_MAX_MS]. Fill values become null. */
export function currentComponentMs(value: unknown): number | null {
  const component = finiteNumber(value);
  if (component === null || Math.abs(component) > CURRENT_SPEED_MAX_MS) {
    return null;
  }
  return component;
}

/** Valid u/v pair whose magnitude is also within CURRENT_SPEED_MAX_MS. */
export function currentUvMs(uValue: unknown, vValue: unknown): { u: number; v: number } | null {
  const u = currentComponentMs(uValue);
  const v = currentComponentMs(vValue);
  if (u === null || v === null) {
    return null;
  }
  if (Math.hypot(u, v) > CURRENT_SPEED_MAX_MS) {
    return null;
  }
  return { u, v };
}

function readLayer(
  grid: CoverageGrid,
  layer: LayerParameters,
  time: number,
  y: number,
  x: number,
): NativeSample | null {
  const uv = currentUvMs(
    grid.parameters[layer.u]?.[time]?.[y]?.[x],
    grid.parameters[layer.v]?.[time]?.[y]?.[x],
  );
  if (!uv) {
    return null;
  }
  return {
    u: uv.u,
    v: uv.v,
    tempC: waterTempC(grid.parameters[layer.temp]?.[time]?.[y]?.[x]),
    depthM: layer.depthM,
  };
}

/** Deepest layer whose u, v and temperature are all valid. Surface counts as 0 m. */
export function pickBottomLayer(
  layers: readonly { depthM: number; u: number | null; v: number | null; tempC: number | null }[],
): BottomPick | null {
  let best: BottomPick | null = null;
  for (const layer of layers) {
    const uv = currentUvMs(layer.u, layer.v);
    const tempC = waterTempC(layer.tempC);
    if (!uv || tempC === null) {
      continue;
    }
    if (!best || layer.depthM >= best.depthM) {
      best = { depthM: layer.depthM, u: uv.u, v: uv.v, tempC };
    }
  }
  return best;
}

function axesLatLon(grid: CoverageGrid): {
  yCount: number;
  xCount: number;
  latitudeAt: (y: number, x: number) => number;
  longitudeAt: (y: number, x: number) => number;
} {
  const yCount = grid.ys.length;
  const xCount = grid.xs.length;
  if (grid.unit === 'degree') {
    return {
      yCount,
      xCount,
      latitudeAt: (y) => grid.ys[y] ?? 0,
      longitudeAt: (_y, x) => grid.xs[x] ?? 0,
    };
  }
  const scale = grid.unit === 'kilometre' ? 1000 : 1;
  const latitudes = new Float64Array(yCount * xCount);
  const longitudes = new Float64Array(yCount * xCount);
  for (let y = 0; y < yCount; y += 1) {
    for (let x = 0; x < xCount; x += 1) {
      const projected = lambertInverse((grid.xs[x] ?? 0) * scale, (grid.ys[y] ?? 0) * scale);
      const index = y * xCount + x;
      latitudes[index] = projected.latitude;
      longitudes[index] = projected.longitude;
    }
  }
  return {
    yCount,
    xCount,
    latitudeAt: (y, x) => latitudes[y * xCount + x] ?? 0,
    longitudeAt: (y, x) => longitudes[y * xCount + x] ?? 0,
  };
}

function currentFromUv(u: number, v: number): DiveCurrent {
  const toward = (Math.atan2(u, v) * 180) / Math.PI;
  return {
    directionDegrees: normalizeDegrees(toward),
    speed: Math.hypot(u, v),
    unit: 'm/s',
  };
}

function levelSample(sample: NativeSample, includeBottom: boolean): DiveLevelSample {
  const packed: DiveLevelSample = { current: currentFromUv(sample.u, sample.v) };
  if (sample.tempC !== null) {
    packed.waterTempC = sample.tempC;
  }
  if (includeBottom) {
    packed.bottomDepthM = sample.depthM;
  }
  return packed;
}

function strongestLevelGrid(input: {
  yCount: number;
  xCount: number;
  latitudeAt: (y: number, x: number) => number;
  longitudeAt: (y: number, x: number) => number;
  sampleAt: (y: number, x: number) => NativeSample | null;
  bounds: Bbox;
  includeBottom: boolean;
}): (DiveLevelSample | null)[][] {
  const max = VISIBLE_AXIS_MAX;
  const box = input.bounds;
  const latSpan = Math.max(box.north - box.south, 1e-9);
  const lonSpan = Math.max(box.east - box.west, 1e-9);
  const bestSpeed = new Float64Array(max * max);
  bestSpeed.fill(Number.NaN);
  const winners: (NativeSample | null)[] = Array.from({ length: max * max }, () => null);
  for (let y = 0; y < input.yCount; y += 1) {
    for (let x = 0; x < input.xCount; x += 1) {
      const latitude = input.latitudeAt(y, x);
      const longitude = input.longitudeAt(y, x);
      if (
        latitude < box.south ||
        latitude > box.north ||
        longitude < box.west ||
        longitude > box.east
      ) {
        continue;
      }
      const sample = input.sampleAt(y, x);
      if (!sample) {
        continue;
      }
      const speed = Math.hypot(sample.u, sample.v);
      if (!Number.isFinite(speed)) {
        continue;
      }
      let iy = Math.floor(((latitude - box.south) / latSpan) * max);
      let ix = Math.floor(((longitude - box.west) / lonSpan) * max);
      if (iy >= max) {
        iy = max - 1;
      } else if (iy < 0) {
        iy = 0;
      }
      if (ix >= max) {
        ix = max - 1;
      } else if (ix < 0) {
        ix = 0;
      }
      const slot = iy * max + ix;
      const chosen = bestSpeed[slot] ?? Number.NaN;
      if (!Number.isFinite(chosen) || speed > chosen) {
        bestSpeed[slot] = speed;
        winners[slot] = sample;
      }
    }
  }
  const rows: (DiveLevelSample | null)[][] = [];
  for (let iy = 0; iy < max; iy += 1) {
    const row: (DiveLevelSample | null)[] = [];
    for (let ix = 0; ix < max; ix += 1) {
      const winner = winners[iy * max + ix];
      row.push(winner ? levelSample(winner, input.includeBottom) : null);
    }
    rows.push(row);
  }
  return rows;
}

function latticeTimes(
  grid: CoverageGrid,
  earliestMs: number,
  latestMs: number,
): { index: number; iso: string; time: number }[] {
  return grid.times
    .flatMap((iso, index) => {
      const time = Date.parse(iso);
      if (Number.isNaN(time)) {
        return [];
      }
      if (time < earliestMs - 60_000 || time > latestMs + 60_000) {
        return [];
      }
      const offset = time - earliestMs;
      const nearest = Math.round(offset / FORECAST_STEP_MS);
      if (nearest < 0 || nearest > 16 || Math.abs(offset - nearest * FORECAST_STEP_MS) > 90_000) {
        return [];
      }
      return [{ index, time, iso }];
    })
    .sort((left, right) => left.time - right.time);
}

function emptyRows(): DiveCell[][] {
  return Array.from({ length: VISIBLE_AXIS_MAX }, () =>
    Array.from({ length: VISIBLE_AXIS_MAX }, () => ({})),
  );
}

export function diveForecastFromCoverage(input: {
  grid: CoverageGrid;
  collection: string;
  regionId: string;
  model: string;
  modelRunAt: string;
  fetchedAt: string;
  earliestMs: number;
  latestMs: number;
  bounds: Bbox;
  steps: readonly string[];
  license: string;
  licenseUrl: string;
  attribution: string;
}): DiveForecast {
  const axes = axesLatLon(input.grid);
  const named = namedDepthMapping(input.collection);
  const ladder = bottomLayers(input.collection);
  const latitudes = Array.from(
    { length: VISIBLE_AXIS_MAX },
    (_, index) => input.bounds.south + (index + 0.5) * ((input.bounds.north - input.bounds.south) / VISIBLE_AXIS_MAX),
  );
  const longitudes = Array.from(
    { length: VISIBLE_AXIS_MAX },
    (_, index) => input.bounds.west + (index + 0.5) * ((input.bounds.east - input.bounds.west) / VISIBLE_AXIS_MAX),
  );
  const ordered = latticeTimes(input.grid, input.earliestMs, input.latestMs);
  const byStep = new Map(ordered.map((step) => [step.iso.replace('.000Z', 'Z'), step]));
  const samples = input.steps.map((step) => {
    const match =
      byStep.get(step) ??
      ordered.find((item) => Math.abs(item.time - Date.parse(step)) <= 90_000);
    if (!match) {
      return emptyRows();
    }
    const time = match.index;
    const surface = strongestLevelGrid({
      ...axes,
      bounds: input.bounds,
      includeBottom: false,
      sampleAt: (y, x) => readLayer(input.grid, named.surface, time, y, x),
    });
    const five = strongestLevelGrid({
      ...axes,
      bounds: input.bounds,
      includeBottom: false,
      sampleAt: (y, x) => readLayer(input.grid, named['5m'], time, y, x),
    });
    const ten = strongestLevelGrid({
      ...axes,
      bounds: input.bounds,
      includeBottom: false,
      sampleAt: (y, x) => readLayer(input.grid, named['10m'], time, y, x),
    });
    const bottom = strongestLevelGrid({
      ...axes,
      bounds: input.bounds,
      includeBottom: true,
      sampleAt: (y, x) => {
        const pick = pickBottomLayer(
          ladder.map((layer) => {
            const sample = readLayer(input.grid, layer, time, y, x);
            return {
              depthM: layer.depthM,
              u: sample?.u ?? null,
              v: sample?.v ?? null,
              tempC: sample?.tempC ?? waterTempC(input.grid.parameters[layer.temp]?.[time]?.[y]?.[x]),
            };
          }),
        );
        return pick ? { u: pick.u, v: pick.v, tempC: pick.tempC, depthM: pick.depthM } : null;
      },
    });
    return latitudes.map((_, iy) =>
      longitudes.map((__, ix) => {
        const cell: DiveCell = {};
        const surfaceSample = surface[iy]?.[ix];
        const fiveSample = five[iy]?.[ix];
        const tenSample = ten[iy]?.[ix];
        const bottomSample = bottom[iy]?.[ix];
        if (surfaceSample) {
          cell.surface = surfaceSample;
        }
        if (fiveSample) {
          cell['5m'] = fiveSample;
        }
        if (tenSample) {
          cell['10m'] = tenSample;
        }
        if (bottomSample) {
          cell.bottom = bottomSample;
        }
        return cell;
      }),
    );
  });
  const last = input.steps[input.steps.length - 1] ?? input.fetchedAt;
  return {
    regionId: input.regionId,
    providerId: 'dmi-edr',
    model: input.model,
    modelRunAt: input.modelRunAt,
    fetchedAt: input.fetchedAt,
    expiresAt: new Date(Date.parse(last) + FORECAST_STEP_MS).toISOString().replace('.000Z', 'Z'),
    license: input.license,
    licenseUrl: input.licenseUrl,
    attribution: input.attribution,
    timeAxis: [...input.steps],
    depthLevels: ['surface', '5m', '10m', 'bottom'],
    geometry: { kind: 'grid', latitudes, longitudes, samples },
  };
}
