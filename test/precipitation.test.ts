import { gzipSync } from 'node:zlib';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { parseCoverage } from '../src/app/coverage';
import { forecastFromCoverage } from '../src/app/convert';
import { mmPer3hFromCumulative } from '../src/app/precipitation';
import type { ForecastSample, NeutralForecast } from '../src/app/types';
import { DATA_ATTRIBUTION } from '../src/config';
import { buildDataset } from '../src/pipeline';
import { serializeTile } from '../src/serializeTile';
import { coverageBody, jsonResponse, scriptedHttp } from './support';

const NOW = new Date('2026-11-25T18:20:00.000Z');
const START = '2026-11-25T18:00:00Z';
const PLUS3 = '2026-11-25T21:00:00Z';
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function tile(samples: NeutralForecast['geometry'], timeAxis = [START]): NeutralForecast {
  return {
    regionId: 'dk',
    providerId: 'dmi-edr',
    model: 'harmonie_dini_sf',
    modelRunAt: '2026-11-25T15:00:00.000Z',
    fetchedAt: '2026-11-25T18:00:00.000Z',
    expiresAt: '2026-11-25T21:00:00Z',
    license: 'CC BY 4.0',
    licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
    attribution: DATA_ATTRIBUTION,
    timeAxis,
    geometry: samples,
  };
}

function windCube(input: {
  times: string[];
  precipitation?: Array<number | null>;
}): unknown {
  const values = input.times.flatMap(() => [0, 2, 0, 2]);
  const ranges: Record<string, unknown> = {
    'wind-10m-u': { shape: [input.times.length, 2, 2], values },
    'wind-10m-v': { shape: [input.times.length, 2, 2], values: values.map(() => 1) },
  };
  if (input.precipitation) {
    ranges['total-precipitation'] = {
      shape: [input.times.length, 2, 2],
      values: input.precipitation,
    };
  }
  return {
    type: 'Coverage',
    domain: {
      type: 'Domain',
      axes: {
        t: { values: input.times },
        x: { values: [10.1, 10.11] },
        y: { values: [55.1, 55.11] },
      },
    },
    ranges,
  };
}

function convertWind(raw: unknown) {
  const grid = parseCoverage(raw);
  return forecastFromCoverage({
    grid: grid!,
    kind: 'wind',
    regionId: 'dk',
    model: 'harmonie_dini_sf',
    modelRunAt: NOW.toISOString(),
    fetchedAt: NOW.toISOString(),
    nowMs: Date.parse(START),
    earliestMs: Date.parse(START),
    latestMs: Date.parse(START) + 48 * 60 * 60 * 1000,
    bounds: { west: 10, south: 55, east: 12, north: 57 },
  });
}

function filledPrecipitation(forecast: NeutralForecast | null): number[] {
  if (forecast?.geometry.kind !== 'grid') {
    throw new Error('expected a grid');
  }
  return forecast.geometry.samples.flatMap((step) =>
    step.flatMap((row) =>
      row.flatMap((cell) => (cell.precipitation ? [cell.precipitation.mmPer3h] : [])),
    ),
  );
}

function sailingTile(withPrecipitation: boolean): NeutralForecast {
  const times = Array.from({ length: 17 }, (_, step) =>
    new Date(Date.parse(START) + step * 3 * 60 * 60 * 1000).toISOString().replace('.000Z', 'Z'),
  );
  const latitudes = Array.from({ length: 10 }, (_, index) => 55.4 + index * 0.09);
  const longitudes = Array.from({ length: 10 }, (_, index) => 10.1 + index * 0.16);
  return tile(
    {
      kind: 'grid',
      latitudes,
      longitudes,
      samples: times.map((_, time) =>
        latitudes.map((_, y) =>
          longitudes.map((__, x) => {
            const sample: ForecastSample = {
              wind: {
                directionDegrees: (time * 17 + y * 11 + x * 7) % 360,
                speed: 2 + ((time + y + x) % 9) * 0.3,
                unit: 'm/s',
              },
            };
            if (withPrecipitation) {
              sample.precipitation = { mmPer3h: ((time * 3 + y + x) % 17) * 0.1 };
            }
            return sample;
          }),
        ),
      ),
    },
    times,
  );
}

describe('total-precipitation conversion and packing', () => {
  it('converts cumulative totals to 0 and non-zero mm per 3 h and clamps a negative jump', () => {
    expect(mmPer3hFromCumulative(1.4, 1.4)).toBe(0);
    expect(mmPer3hFromCumulative(3.2, 1.1)).toBeCloseTo(2.1, 6);
    expect(mmPer3hFromCumulative(0.4, 1.8)).toBe(0);

    const dryThenRain = [1, 1, 1, 1, 3.4, 3.4, 3.4, 3.4];
    const forecast = convertWind(
      windCube({
        times: [START, PLUS3],
        precipitation: dryThenRain,
      }),
    );
    const amounts = filledPrecipitation(forecast);
    expect(amounts.length).toBeGreaterThan(0);
    expect(amounts.some((mm) => mm === 0)).toBe(true);
    expect(Math.max(...amounts)).toBeCloseTo(2.4, 6);

    const json = serializeTile(forecast!);
    expect(json).toContain('"precipitation":{"mmPer3h":0}');
    expect(json).toContain('"precipitation":{"mmPer3h":2.4}');
    const written = JSON.parse(json) as NeutralForecast;
    if (written.geometry.kind !== 'grid') {
      throw new Error('expected a written grid');
    }
    expect(written.geometry.samples[0]?.[0]?.[0]?.wind).toBeTruthy();
    expect(written.geometry.samples[1]?.flat().some((cell) => cell.precipitation?.mmPer3h === 2.4)).toBe(
      true,
    );

    const reset = convertWind(
      windCube({
        times: [START, PLUS3],
        precipitation: [2, 2, 2, 2, 0.5, 0.5, 0.5, 0.5],
      }),
    );
    const resetAmounts = filledPrecipitation(reset);
    expect(resetAmounts.length).toBeGreaterThan(0);
    expect(resetAmounts.every((mm) => mm === 0)).toBe(true);
  });

  it('keeps wind when total-precipitation is absent and omits the field from the tile', () => {
    const forecast = convertWind(windCube({ times: [START] }));
    expect(forecast?.geometry.kind).toBe('grid');
    if (forecast?.geometry.kind !== 'grid') {
      return;
    }
    expect(forecast.geometry.samples.flat(2).some((cell) => cell.wind)).toBe(true);
    expect(forecast.geometry.samples.flat(2).some((cell) => cell.precipitation)).toBe(false);
    const json = serializeTile(forecast);
    expect(json).toContain('"wind":');
    expect(json).not.toContain('precipitation');
  });

  it('rounds precipitation to 0.1 mm and rejects a non-finite amount', () => {
    const rounded = serializeTile(
      tile({
        kind: 'grid',
        latitudes: [55],
        longitudes: [10],
        samples: [
          [
            [
              {
                wind: { directionDegrees: 10, speed: 3, unit: 'm/s' },
                precipitation: { mmPer3h: 0.14 },
              },
            ],
          ],
        ],
      }),
    );
    expect(rounded).toContain('"precipitation":{"mmPer3h":0.1}');
    expect(rounded).toContain('"wind":');

    const nan = tile({
      kind: 'grid',
      latitudes: [55],
      longitudes: [10],
      samples: [[[{ precipitation: { mmPer3h: Number.NaN } }]]],
    });
    const infinite = tile({
      kind: 'grid',
      latitudes: [55],
      longitudes: [10],
      samples: [[[{ precipitation: { mmPer3h: Number.POSITIVE_INFINITY } }]]],
    });
    expect(() => serializeTile(nan)).toThrow(/not finite/);
    expect(() => serializeTile(infinite)).toThrow(/not finite/);
  });

  it('keeps older wind and current cells readable when precipitation is omitted', () => {
    const json = serializeTile(
      tile({
        kind: 'grid',
        latitudes: [55],
        longitudes: [10, 11],
        samples: [
          [
            [
              { wind: { directionDegrees: 40, speed: 4.2, unit: 'm/s' } },
              { current: { directionDegrees: 200, speed: 0.226, unit: 'm/s' } },
            ],
          ],
        ],
      }),
    );
    const written = JSON.parse(json) as NeutralForecast;
    if (written.geometry.kind !== 'grid') {
      throw new Error('expected a grid');
    }
    expect(written.geometry.samples[0]?.[0]?.[0]).toEqual({
      wind: { directionDegrees: 40, speed: 5, unit: 'm/s' },
    });
    expect(written.geometry.samples[0]?.[0]?.[1]).toEqual({
      current: { directionDegrees: 200, speed: 0.23, unit: 'm/s' },
    });
    expect(json).not.toContain('precipitation');
  });

  it('measures gzip size with and without precipitation for AC-28', () => {
    const withoutPrecip = serializeTile(sailingTile(false));
    const withPrecip = serializeTile(sailingTile(true));
    const gzipWithout = gzipSync(withoutPrecip).byteLength;
    const gzipWith = gzipSync(withPrecip).byteLength;
    const delta = gzipWith - gzipWithout;
    const tiles = 20;
    const sailingDayDelta = delta * tiles;
    const report = `AC-28 gzip bytes without=${gzipWithout} with=${gzipWith} delta=${delta} sailingDay20=${sailingDayDelta}`;
    expect(withPrecip).toContain('"precipitation":');
    expect(withoutPrecip).not.toContain('precipitation');
    expect(delta, report).toBeGreaterThan(0);
    expect(sailingDayDelta, report).toBeLessThan(10 * 1024 * 1024);
    expect(sailingDayDelta, report).toBeLessThanOrEqual(0.18 * 1024 * 1024);
    console.info(report);
  });
});

describe('HARMONIE precipitation fetch', () => {
  it('asks for total-precipitation with wind and writes mmPer3h on the published tile', async () => {
    const outDir = await mkdtemp(path.join(tmpdir(), 'sejl-precip-'));
    dirs.push(outDir);
    const transport = scriptedHttp({
      onCube: (url) => {
        if (!url.includes('harmonie_dini_sf')) {
          return null;
        }
        const body = coverageBody(url) as {
          ranges: Record<string, { values: number[] }>;
        };
        const precip = body.ranges['total-precipitation'];
        if (precip) {
          precip.values = precip.values.map((_, index) => Math.floor(index / 9) * 0.5);
        }
        return jsonResponse(200, body);
      },
    });
    await buildDataset({
      outDir,
      now: NOW,
      tiles: [{ id: 'r0c0', bbox: { west: 10, south: 55, east: 12, north: 57 } }],
      http: transport.http,
      sleep: async () => undefined,
      pauseMs: 0,
    });
    expect(transport.calls.some((url) => url.includes('total-precipitation'))).toBe(true);
    const wind = JSON.parse(await readFile(path.join(outDir, 'wind', 'r0c0.json'), 'utf8')) as NeutralForecast;
    if (wind.geometry.kind !== 'grid') {
      throw new Error('expected a wind grid');
    }
    const amounts = wind.geometry.samples.flat(2).flatMap((cell) =>
      cell.precipitation ? [cell.precipitation.mmPer3h] : [],
    );
    expect(amounts.length).toBeGreaterThan(0);
    expect(amounts.some((mm) => mm === 0)).toBe(true);
    expect(Math.max(...amounts)).toBeGreaterThan(0);
    const current = JSON.parse(await readFile(path.join(outDir, 'current', 'r0c0.json'), 'utf8')) as NeutralForecast;
    if (current.geometry.kind !== 'grid') {
      throw new Error('expected a current grid');
    }
    expect(current.geometry.samples.flat(2).some((cell) => cell.current)).toBe(true);
    expect(current.geometry.samples.flat(2).some((cell) => cell.precipitation)).toBe(false);
  });

  it('still publishes wind and current when the precipitation cube fails', async () => {
    const outDir = await mkdtemp(path.join(tmpdir(), 'sejl-precip-fail-'));
    dirs.push(outDir);
    await buildDataset({
      outDir,
      now: NOW,
      tiles: [{ id: 'r0c0', bbox: { west: 10, south: 55, east: 12, north: 57 } }],
      pauseMs: 0,
      sleep: async () => undefined,
      http: (url) => {
        if (url.includes('/instances') && !url.includes('/cube')) {
          return Promise.resolve(jsonResponse(200, { instances: [{ id: '2026-11-25T150000Z' }] }));
        }
        if (url.includes('total-precipitation')) {
          return Promise.resolve(jsonResponse(400, { message: 'unknown parameter' }));
        }
        return Promise.resolve(jsonResponse(200, coverageBody(url)));
      },
    });
    const wind = JSON.parse(await readFile(path.join(outDir, 'wind', 'r0c0.json'), 'utf8')) as NeutralForecast;
    if (wind.geometry.kind !== 'grid') {
      throw new Error('expected a wind grid');
    }
    expect(wind.geometry.samples.flat(2).some((cell) => cell.wind)).toBe(true);
    expect(wind.geometry.samples.flat(2).some((cell) => cell.precipitation)).toBe(false);
    const current = JSON.parse(await readFile(path.join(outDir, 'current', 'r0c0.json'), 'utf8')) as NeutralForecast;
    if (current.geometry.kind !== 'grid') {
      throw new Error('expected a current grid');
    }
    expect(current.geometry.samples.flat(2).some((cell) => cell.current)).toBe(true);
  });

  it('reuses a previous wind tile that has no precipitation field', async () => {
    const outDir = await mkdtemp(path.join(tmpdir(), 'sejl-precip-reuse-'));
    dirs.push(outDir);
    const previousBody = serializeTile(
      tile({
        kind: 'grid',
        latitudes: [55.1],
        longitudes: [10.1],
        samples: [[[{ wind: { directionDegrees: 90, speed: 4, unit: 'm/s' } }]]],
      }),
    );
    const encoded = new TextEncoder().encode(previousBody);
    await buildDataset({
      outDir,
      now: NOW,
      tiles: [{ id: 'r0c0', bbox: { west: 10, south: 55, east: 12, north: 57 } }],
      pauseMs: 0,
      sleep: async () => undefined,
      http: (url) => {
        if (url.includes('/instances') && !url.includes('/cube')) {
          return Promise.resolve(jsonResponse(200, { instances: [{ id: '2026-11-25T150000Z' }] }));
        }
        if (url.includes('harmonie_dini_sf')) {
          return Promise.resolve(jsonResponse(500, { message: 'down' }));
        }
        return Promise.resolve(jsonResponse(200, coverageBody(url)));
      },
      previous: {
        getTile: (id, kind) =>
          Promise.resolve(
            kind === 'wind'
              ? {
                  id,
                  kind,
                  bbox: { west: 10, south: 55, east: 12, north: 57 },
                  file: 'wind/r0c0.json',
                  bytes: encoded.byteLength,
                  sha256: 'unused',
                  model: 'harmonie_dini_sf',
                  modelRunAt: '2026-11-24T00:00:00.000Z',
                  body: encoded,
                }
              : null,
          ),
      },
    });
    const reused = await readFile(path.join(outDir, 'wind', 'r0c0.json'), 'utf8');
    expect(reused).toBe(previousBody);
    expect(reused).toContain('"wind":');
    expect(reused).not.toContain('precipitation');
    const current = JSON.parse(await readFile(path.join(outDir, 'current', 'r0c0.json'), 'utf8')) as NeutralForecast;
    if (current.geometry.kind !== 'grid') {
      throw new Error('expected a current grid');
    }
    expect(current.geometry.samples.flat(2).some((cell) => cell.current)).toBe(true);
  });
});
