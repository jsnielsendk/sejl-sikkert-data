/**
 * Copied from jsnielsendk/sejl-sikkert-app@58056c45ebf0fd0af913325528f8a61fc6656402
 * Source: src/weather/precipitation.ts
 * mmPer3hFromCumulative, precipitationFromCumulative and mergePrecipitationIntoForecast
 * are the parts the forecast conversion reads.
 */

import { FORECAST_STEP_MS } from './vectorGrid';
import type { NeutralForecast } from './types';

export const PRECIPITATION_HORIZON_HOURS = 48;
export const PRECIPITATION_STEP_HOURS = 3;
/** Inclusive +0 … +48 h on the 3-hour axis. */
export const PRECIPITATION_STEP_COUNT = PRECIPITATION_HORIZON_HOURS / PRECIPITATION_STEP_HOURS + 1;

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Cumulative kg/m² (same as mm) to mm over one 3-hour step.
 * Zero stays zero. A reset or negative jump clamps to 0. Missing values stay missing.
 */
export function mmPer3hFromCumulative(current: unknown, previous: unknown): number | null {
  const now = finiteNumber(current);
  const before = finiteNumber(previous);
  if (now === null || before === null) {
    return null;
  }
  const delta = now - before;
  if (delta <= 0) {
    return 0;
  }
  return delta;
}

export type CumulativeGrid = {
  times: readonly string[];
  latitudes: readonly number[];
  longitudes: readonly number[];
  /** values[time][lat][lon], cumulative mm. Null is missing. */
  values: readonly (readonly (readonly (number | null)[])[])[];
};

export type PrecipitationGrid = {
  times: string[];
  latitudes: number[];
  longitudes: number[];
  /** mmPer3h[time][lat][lon]. Null is missing. */
  mmPer3h: (number | null)[][][];
};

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

/**
 * Keep +0, +3, …, +48 h and convert each cell from cumulative totals to mm / 3 h.
 * The first step is 0 when the previous accumulation is outside the series.
 */
export function precipitationFromCumulative(
  grid: CumulativeGrid,
  startMs: number,
): PrecipitationGrid | null {
  if (grid.times.length === 0 || grid.latitudes.length === 0 || grid.longitudes.length === 0) {
    return null;
  }
  const times: string[] = [];
  const mmPer3h: (number | null)[][][] = [];
  for (let step = 0; step < PRECIPITATION_STEP_COUNT; step += 1) {
    const target = startMs + step * FORECAST_STEP_MS;
    const currentIndex = timeIndexNear(grid.times, target);
    if (currentIndex < 0) {
      continue;
    }
    const previousIndex = timeIndexNear(grid.times, target - FORECAST_STEP_MS);
    const iso = grid.times[currentIndex];
    if (!iso) {
      continue;
    }
    const rows: (number | null)[][] = [];
    for (let y = 0; y < grid.latitudes.length; y += 1) {
      const row: (number | null)[] = [];
      for (let x = 0; x < grid.longitudes.length; x += 1) {
        const current = grid.values[currentIndex]?.[y]?.[x] ?? null;
        if (previousIndex < 0) {
          row.push(finiteNumber(current) === null ? null : 0);
          continue;
        }
        const previous = grid.values[previousIndex]?.[y]?.[x] ?? null;
        row.push(mmPer3hFromCumulative(current, previous));
      }
      rows.push(row);
    }
    times.push(iso);
    mmPer3h.push(rows);
  }
  if (times.length === 0) {
    return null;
  }
  return {
    times,
    latitudes: [...grid.latitudes],
    longitudes: [...grid.longitudes],
    mmPer3h,
  };
}

function nearestIndex(values: readonly number[], target: number): number {
  let best = 0;
  let bestDelta = Number.POSITIVE_INFINITY;
  values.forEach((value, index) => {
    const delta = Math.abs(value - target);
    if (delta < bestDelta) {
      best = index;
      bestDelta = delta;
    }
  });
  return best;
}

export function mergePrecipitationIntoForecast(
  forecast: NeutralForecast,
  grid: PrecipitationGrid,
): NeutralForecast {
  if (forecast.geometry.kind !== 'grid') {
    return forecast;
  }
  const samples = forecast.geometry.samples.map((step, time) => {
    const precipTime = grid.times.indexOf(forecast.timeAxis[time] ?? '');
    return step.map((row, y) =>
      row.map((sample, x) => {
        const latitude =
          forecast.geometry.kind === 'grid' ? (forecast.geometry.latitudes[y] ?? 0) : 0;
        const longitude =
          forecast.geometry.kind === 'grid' ? (forecast.geometry.longitudes[x] ?? 0) : 0;
        const mm =
          precipTime >= 0
            ? (grid.mmPer3h[precipTime]?.[y]?.[x] ?? null)
            : nearestPrecip(grid, forecast.timeAxis[time] ?? '', latitude, longitude);
        if (mm === null || !Number.isFinite(mm) || mm < 0) {
          return sample;
        }
        return { ...sample, precipitation: { mmPer3h: mm } };
      }),
    );
  });
  return {
    ...forecast,
    geometry: {
      ...forecast.geometry,
      samples,
    },
  };
}

function nearestPrecip(
  grid: PrecipitationGrid,
  instant: string,
  latitude: number,
  longitude: number,
): number | null {
  const time = timeIndexNear(grid.times, Date.parse(instant), 90 * 60 * 1000);
  if (time < 0) {
    return null;
  }
  const y = nearestIndex(grid.latitudes, latitude);
  const x = nearestIndex(grid.longitudes, longitude);
  return grid.mmPer3h[time]?.[y]?.[x] ?? null;
}
