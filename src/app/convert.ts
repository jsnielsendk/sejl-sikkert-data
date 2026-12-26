/**
 * Copied from jsnielsendk/sejl-sikkert-app@58056c45ebf0fd0af913325528f8a61fc6656402
 * Source: src/features/weather/dmi/convert.ts
 * forecastFromCoverage is the path the app uses for a DMI cube: hours on the
 * 3-hour lattice from +0 through +48, then strongestBoxGrid at 10 by 10.
 * Wind cubes also attach total-precipitation as ForecastSample.precipitation.mmPer3h
 * and gust-wind-speed-10m as WindVector.gustSpeed. Gust packing follows
 * jsnielsendk/sejl-sikkert-app@636e5f2efd630e252cb0b08319fa310ba8bee647 (PR #161, pending merge).
 * Current cubes attach sea-mean-deviation as ForecastSample.waterLevel.
 * The published files replace attribution with the sentence required in this repo.
 */

import {
  mergePrecipitationIntoForecast,
  precipitationFromCumulative,
  type CumulativeGrid,
} from './precipitation';
import type { ForecastSample, NeutralForecast } from './types';
import { assertNeutralForecast } from './validate';
import { FORECAST_STEP_MS, strongestBoxGrid, type TimeVectorGrid } from './vectorGrid';

import type { CoverageGrid } from './coverage';
import { lambertInverse, normalizeDegrees, rotateGridVectorToTrue } from './lambert';

export const DMI_PROVIDER_ID = 'dmi-edr';
export const DMI_ATTRIBUTION = 'Baseret på data fra DMI og efterfølgende bearbejdet';
export const DMI_LICENSE = 'CC BY 4.0';
export const DMI_LICENSE_URL = 'https://creativecommons.org/licenses/by/4.0/';

type LonLatBounds = {
  west: number;
  south: number;
  east: number;
  north: number;
};

export function forecastFromCoverage(input: {
  grid: CoverageGrid;
  kind: 'wind' | 'current';
  regionId: string;
  model: string;
  modelRunAt: string;
  fetchedAt: string;
  nowMs: number;
  earliestMs: number;
  latestMs: number;
  bounds: LonLatBounds;
}): NeutralForecast | null {
  const inWindow = input.grid.times.flatMap((iso, index) => {
    const time = Date.parse(iso);
    if (Number.isNaN(time)) {
      return [];
    }
    if (time < input.earliestMs - 60_000 || time > input.latestMs + 60_000) {
      return [];
    }
    const offset = time - input.earliestMs;
    const nearest = Math.round(offset / FORECAST_STEP_MS);
    if (nearest < 0 || nearest > 16 || Math.abs(offset - nearest * FORECAST_STEP_MS) > 90_000) {
      return [];
    }
    return [{ index, time, iso }];
  });
  if (inWindow.length === 0) {
    return null;
  }
  const ordered = [...inWindow].sort((left, right) => left.time - right.time);
  const axes = axesLatLon(input.grid);
  const reader = sampleReader(input.grid, input.kind, axes.longitudeAt);
  const forecast = forecastFromTimeGrid({
    regionId: input.regionId,
    model: input.model,
    modelRunAt: input.modelRunAt,
    fetchedAt: input.fetchedAt,
    kind: input.kind,
    grid: strongestBoxGrid({
      times: ordered.map((step) => step.iso),
      yCount: axes.yCount,
      xCount: axes.xCount,
      latitudeAt: axes.latitudeAt,
      longitudeAt: axes.longitudeAt,
      speedAt: (time, y, x) => reader.speedAt(ordered[time]?.index ?? 0, y, x),
      directionAt: (time, y, x) => reader.directionAt(ordered[time]?.index ?? 0, y, x),
      bounds: input.bounds,
    }),
  });
  if (!forecast) {
    return forecast;
  }
  if (input.kind === 'current') {
    try {
      return attachWaterLevel(forecast, input.grid, axes);
    } catch {
      return forecast;
    }
  }
  if (input.kind !== 'wind') {
    return forecast;
  }
  let packed = forecast;
  try {
    packed = attachPrecipitation(forecast, input.grid, axes, input.earliestMs);
  } catch {
    packed = forecast;
  }
  try {
    return attachGust(packed, input.grid, axes);
  } catch {
    return packed;
  }
}

function attachPrecipitation(
  forecast: NeutralForecast,
  grid: CoverageGrid,
  axes: ReturnType<typeof axesLatLon>,
  startMs: number,
): NeutralForecast {
  const slab = grid.parameters['total-precipitation'];
  if (!slab || forecast.geometry.kind !== 'grid') {
    return forecast;
  }
  const { nativeLat, nativeLon } = nativeAxes(axes);
  const values = slab.map((plane) =>
    plane.map((row) => row.map((value) => (typeof value === 'number' ? value : null))),
  );
  const aligned = {
    times: forecast.timeAxis.slice(),
    latitudes: forecast.geometry.latitudes.slice(),
    longitudes: forecast.geometry.longitudes.slice(),
    mmPer3h: forecast.timeAxis.map((time) =>
      forecast.geometry.kind === 'grid'
        ? forecast.geometry.latitudes.map((latitude) =>
            forecast.geometry.kind === 'grid'
              ? forecast.geometry.longitudes.map((longitude) =>
                  mmAtNative(
                    grid.times,
                    values,
                    nativeLat,
                    nativeLon,
                    startMs,
                    time,
                    latitude,
                    longitude,
                  ),
                )
              : [],
          )
        : [],
    ),
  };
  const merged = mergePrecipitationIntoForecast(forecast, aligned);
  try {
    assertNeutralForecast(merged);
    return merged;
  } catch {
    return forecast;
  }
}

function nearestNativeCell(
  nativeLat: readonly (readonly number[])[],
  nativeLon: readonly (readonly number[])[],
  latitude: number,
  longitude: number,
): { y: number; x: number } {
  let bestY = 0;
  let bestX = 0;
  let best = Number.POSITIVE_INFINITY;
  nativeLat.forEach((row, y) => {
    row.forEach((lat, x) => {
      const lon = nativeLon[y]?.[x] ?? 0;
      const distance = Math.hypot(lat - latitude, lon - longitude);
      if (distance < best) {
        best = distance;
        bestY = y;
        bestX = x;
      }
    });
  });
  return { y: bestY, x: bestX };
}

function nativeAxes(axes: ReturnType<typeof axesLatLon>): {
  nativeLat: number[][];
  nativeLon: number[][];
} {
  const nativeLat: number[][] = [];
  const nativeLon: number[][] = [];
  for (let y = 0; y < axes.yCount; y += 1) {
    const latRow: number[] = [];
    const lonRow: number[] = [];
    for (let x = 0; x < axes.xCount; x += 1) {
      latRow.push(axes.latitudeAt(y, x));
      lonRow.push(axes.longitudeAt(y, x));
    }
    nativeLat.push(latRow);
    nativeLon.push(lonRow);
  }
  return { nativeLat, nativeLon };
}

/** Inclusive physical range for Danish sea-mean-deviation, metres. */
export const WATER_LEVEL_MIN_M = -5;
export const WATER_LEVEL_MAX_M = 5;

/** Finite metres in range, including 0. Missing, NaN, Infinity and outliers become null. */
export function waterLevelMeters(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return null;
  }
  if (value < WATER_LEVEL_MIN_M || value > WATER_LEVEL_MAX_M) {
    return null;
  }
  return value;
}

function attachWaterLevel(
  forecast: NeutralForecast,
  grid: CoverageGrid,
  axes: ReturnType<typeof axesLatLon>,
): NeutralForecast {
  if (forecast.geometry.kind !== 'grid') {
    return forecast;
  }
  const slab = grid.parameters['sea-mean-deviation'];
  const { nativeLat, nativeLon } = nativeAxes(axes);
  const samples = forecast.geometry.samples.map((step, time) => {
    const instant = forecast.timeAxis[time] ?? '';
    const levelTime = timeIndexNear(grid.times, Date.parse(instant));
    return step.map((row, y) =>
      row.map((sample, x) => {
        if (!sample.current || forecast.geometry.kind !== 'grid') {
          return sample;
        }
        if (!slab) {
          return { ...sample, waterLevel: null };
        }
        const latitude = forecast.geometry.latitudes[y] ?? 0;
        const longitude = forecast.geometry.longitudes[x] ?? 0;
        const cell = nearestNativeCell(nativeLat, nativeLon, latitude, longitude);
        const raw = levelTime >= 0 ? (slab[levelTime]?.[cell.y]?.[cell.x] ?? null) : null;
        return { ...sample, waterLevel: waterLevelMeters(raw) };
      }),
    );
  });
  const merged: NeutralForecast = {
    ...forecast,
    geometry: { ...forecast.geometry, samples },
  };
  try {
    assertNeutralForecast(merged);
    return merged;
  } catch {
    return forecast;
  }
}

function attachGust(
  forecast: NeutralForecast,
  grid: CoverageGrid,
  axes: ReturnType<typeof axesLatLon>,
): NeutralForecast {
  const slab = grid.parameters['gust-wind-speed-10m'];
  if (!slab || forecast.geometry.kind !== 'grid') {
    return forecast;
  }
  const { nativeLat, nativeLon } = nativeAxes(axes);
  const samples = forecast.geometry.samples.map((step, time) => {
    const instant = forecast.timeAxis[time] ?? '';
    const gustTime = timeIndexNear(grid.times, Date.parse(instant));
    return step.map((row, y) =>
      row.map((sample, x) => {
        if (!sample.wind || forecast.geometry.kind !== 'grid') {
          return sample;
        }
        const latitude = forecast.geometry.latitudes[y] ?? 0;
        const longitude = forecast.geometry.longitudes[x] ?? 0;
        const cell = nearestNativeCell(nativeLat, nativeLon, latitude, longitude);
        const gust = gustTime >= 0 ? (slab[gustTime]?.[cell.y]?.[cell.x] ?? null) : null;
        if (typeof gust !== 'number' || !Number.isFinite(gust) || gust < 0) {
          return sample;
        }
        return { ...sample, wind: { ...sample.wind, gustSpeed: gust } };
      }),
    );
  });
  const merged: NeutralForecast = {
    ...forecast,
    geometry: { ...forecast.geometry, samples },
  };
  try {
    assertNeutralForecast(merged);
    return merged;
  } catch {
    return forecast;
  }
}

function timeIndexNear(times: readonly string[], targetMs: number, skewMs = 90_000): number {
  let best = -1;
  let bestSkew = Number.POSITIVE_INFINITY;
  times.forEach((iso, index) => {
    const parsed = Date.parse(iso);
    if (Number.isNaN(parsed)) {
      return;
    }
    const skew = Math.abs(parsed - targetMs);
    if (skew <= skewMs && skew < bestSkew) {
      best = index;
      bestSkew = skew;
    }
  });
  return best;
}

function mmAtNative(
  times: readonly string[],
  values: readonly (readonly (readonly (number | null)[])[])[],
  nativeLat: readonly (readonly number[])[],
  nativeLon: readonly (readonly number[])[],
  startMs: number,
  instant: string,
  latitude: number,
  longitude: number,
): number | null {
  const nearest = nearestNativeCell(nativeLat, nativeLon, latitude, longitude);
  const bestY = nearest.y;
  const bestX = nearest.x;
  const series: CumulativeGrid = {
    times,
    latitudes: [latitude],
    longitudes: [longitude],
    values: values.map((plane) => [[plane[bestY]?.[bestX] ?? null]]),
  };
  const precip = precipitationFromCumulative(series, startMs);
  if (!precip) {
    return null;
  }
  const time = precip.times.indexOf(instant);
  const mm = time >= 0 ? (precip.mmPer3h[time]?.[0]?.[0] ?? null) : null;
  return typeof mm === 'number' && Number.isFinite(mm) && mm >= 0 ? mm : null;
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

function sampleReader(
  grid: CoverageGrid,
  kind: 'wind' | 'current',
  longitudeAt: (y: number, x: number) => number,
): {
  speedAt: (time: number, y: number, x: number) => number;
  directionAt: (time: number, y: number, x: number) => number;
} {
  const parameters = grid.parameters;
  const speedGrid = parameters['wind-speed-10m'] ?? parameters['wind-speed'] ?? null;
  const dirGrid = parameters['wind-dir-10m'] ?? parameters['wind-dir'] ?? null;
  const uName = kind === 'wind' ? 'wind-10m-u' : 'current-u';
  const vName = kind === 'wind' ? 'wind-10m-v' : 'current-v';
  const uGrid = parameters[uName] ?? (kind === 'wind' ? parameters['wind-u'] : null) ?? null;
  const vGrid = parameters[vName] ?? (kind === 'wind' ? parameters['wind-v'] : null) ?? null;
  const projected = grid.unit !== 'degree';
  const scratch = { u: 0, v: 0 };
  const components = (time: number, y: number, x: number): boolean => {
    const u = uGrid?.[time]?.[y]?.[x];
    const v = vGrid?.[time]?.[y]?.[x];
    if (typeof u !== 'number' || typeof v !== 'number') {
      return false;
    }
    if (!projected || kind !== 'wind') {
      scratch.u = u;
      scratch.v = v;
      return true;
    }
    rotateGridVectorToTrue(u, v, longitudeAt(y, x), scratch);
    return true;
  };
  return {
    speedAt: (time, y, x) => {
      const speed = speedGrid?.[time]?.[y]?.[x];
      const direction = dirGrid?.[time]?.[y]?.[x];
      if (typeof speed === 'number' && typeof direction === 'number') {
        return speed;
      }
      if (!components(time, y, x)) {
        return Number.NaN;
      }
      return Math.hypot(scratch.u, scratch.v);
    },
    directionAt: (time, y, x) => {
      const speed = speedGrid?.[time]?.[y]?.[x];
      const direction = dirGrid?.[time]?.[y]?.[x];
      if (typeof speed === 'number' && typeof direction === 'number') {
        return normalizeDegrees(direction);
      }
      if (!components(time, y, x)) {
        return 0;
      }
      const toward = (Math.atan2(scratch.u, scratch.v) * 180) / Math.PI;
      return normalizeDegrees(kind === 'current' ? toward : toward + 180);
    },
  };
}

function forecastFromTimeGrid(input: {
  regionId: string;
  model: string;
  modelRunAt: string;
  fetchedAt: string;
  kind: 'wind' | 'current';
  grid: TimeVectorGrid;
}): NeutralForecast | null {
  const kept = input.grid.times.flatMap((time, index) => {
    const rows = input.grid.cells[index] ?? [];
    if (!rows.some((row) => row.some((cell) => cell))) {
      return [];
    }
    return [{ time, rows: rows.map((row) => row.map((cell) => sampleFor(input.kind, cell))) }];
  });
  const last = kept[kept.length - 1];
  if (!last) {
    return null;
  }
  const validUntil = new Date(Date.parse(last.time) + FORECAST_STEP_MS)
    .toISOString()
    .replace('.000Z', 'Z');
  const forecast: NeutralForecast = {
    regionId: input.regionId,
    providerId: DMI_PROVIDER_ID,
    model: input.model,
    modelRunAt: input.modelRunAt,
    fetchedAt: input.fetchedAt,
    expiresAt: validUntil,
    license: DMI_LICENSE,
    licenseUrl: DMI_LICENSE_URL,
    attribution: DMI_ATTRIBUTION,
    timeAxis: kept.map((step) => step.time),
    geometry: {
      kind: 'grid',
      latitudes: input.grid.latitudes,
      longitudes: input.grid.longitudes,
      samples: kept.map((step) => step.rows),
    },
  };
  assertNeutralForecast(forecast);
  return forecast;
}

function sampleFor(
  kind: 'wind' | 'current',
  cell: TimeVectorGrid['cells'][number][number][number],
): ForecastSample {
  if (!cell) {
    return {};
  }
  const vector = {
    directionDegrees: cell.directionDegrees,
    speed: cell.speed,
    unit: 'm/s' as const,
  };
  return kind === 'wind' ? { wind: vector } : { current: vector };
}
