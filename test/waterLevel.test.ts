import { gzipSync } from 'node:zlib';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { parseCoverage } from '../src/app/coverage';
import { forecastFromCoverage, waterLevelMeters } from '../src/app/convert';
import type { ForecastSample, NeutralForecast } from '../src/app/types';
import { assertNeutralForecast } from '../src/app/validate';
import { DATA_ATTRIBUTION, tilesFromConfig } from '../src/config';
import { buildDataset } from '../src/pipeline';
import { serializeTile } from '../src/serializeTile';
import { coverageBody, jsonResponse, scriptedHttp } from './support';

const NOW = new Date('2026-11-25T18:20:00.000Z');
const START = '2026-11-25T18:00:00Z';
const PLUS3 = '2026-11-25T21:00:00Z';
const PLUS48 = '2026-11-27T18:00:00Z';
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function tile(samples: NeutralForecast['geometry'], timeAxis = [START]): NeutralForecast {
  return {
    regionId: 'dk',
    providerId: 'dmi-edr',
    model: 'dkss_idw',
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

function currentCube(input: {
  times: string[];
  waterLevel?: Array<number | null>;
}): unknown {
  const values = input.times.flatMap(() => [0.2, 0.2, 0.2, 0.2]);
  const ranges: Record<string, unknown> = {
    'current-u': { shape: [input.times.length, 2, 2], values },
    'current-v': { shape: [input.times.length, 2, 2], values: values.map(() => 0.1) },
  };
  if (input.waterLevel) {
    ranges['sea-mean-deviation'] = {
      shape: [input.times.length, 2, 2],
      values: input.waterLevel,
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

function convertCurrent(raw: unknown) {
  const grid = parseCoverage(raw);
  return forecastFromCoverage({
    grid: grid!,
    kind: 'current',
    regionId: 'dk',
    model: 'dkss_idw',
    modelRunAt: NOW.toISOString(),
    fetchedAt: NOW.toISOString(),
    nowMs: Date.parse(START),
    earliestMs: Date.parse(START),
    latestMs: Date.parse(START) + 48 * 60 * 60 * 1000,
    bounds: { west: 10, south: 55, east: 12, north: 57 },
  });
}

function filledWaterLevels(forecast: NeutralForecast | null): Array<number | null> {
  if (forecast?.geometry.kind !== 'grid') {
    throw new Error('expected a grid');
  }
  return forecast.geometry.samples.flatMap((step) =>
    step.flatMap((row) =>
      row.flatMap((cell) => (cell.current && cell.waterLevel !== undefined ? [cell.waterLevel] : [])),
    ),
  );
}

function sailingCurrentTile(withWaterLevel: boolean): NeutralForecast {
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
              current: {
                directionDegrees: (time * 17 + y * 11 + x * 7) % 360,
                speed: 0.1 + ((time + y + x) % 9) * 0.03,
                unit: 'm/s',
              },
            };
            if (withWaterLevel) {
              sample.waterLevel = (((time * 3 + y + x) % 17) - 8) * 0.05;
            }
            return sample;
          }),
        ),
      ),
    },
    times,
  );
}

function hours48(): string[] {
  return Array.from({ length: 17 }, (_, step) =>
    new Date(Date.parse(START) + step * 3 * 60 * 60 * 1000).toISOString().replace('.000Z', 'Z'),
  );
}

describe('sea-mean-deviation conversion and packing', () => {
  it('packs positive, negative and zero waterLevel and rounds to 0.01 m', () => {
    expect(waterLevelMeters(0.35)).toBe(0.35);
    expect(waterLevelMeters(-0.42)).toBe(-0.42);
    expect(waterLevelMeters(0)).toBe(0);
    expect(waterLevelMeters(0.0)).toBe(0);

    const forecast = convertCurrent(
      currentCube({
        times: [START, PLUS3],
        waterLevel: [0.354, 0.354, 0.354, 0.354, -0.424, -0.424, -0.424, -0.424],
      }),
    );
    const levels = filledWaterLevels(forecast);
    expect(levels.length).toBeGreaterThan(0);
    expect(levels.some((level) => level === 0.354)).toBe(true);
    expect(levels.some((level) => level === -0.424)).toBe(true);
    expect(forecast?.geometry.kind).toBe('grid');
    if (forecast?.geometry.kind !== 'grid') {
      return;
    }
    expect(forecast.geometry.samples.flat(2).some((cell) => cell.current)).toBe(true);
    assertNeutralForecast(forecast);

    const json = serializeTile(forecast);
    expect(json).toContain('"waterLevel":0.35');
    expect(json).toContain('"waterLevel":-0.42');
    const written = JSON.parse(json) as NeutralForecast;
    if (written.geometry.kind !== 'grid') {
      throw new Error('expected a written grid');
    }
    expect(written.geometry.samples[0]?.flat().some((cell) => cell.waterLevel === 0.35)).toBe(true);
    expect(written.geometry.samples[1]?.flat().some((cell) => cell.waterLevel === -0.42)).toBe(true);

    const zero = convertCurrent(
      currentCube({
        times: [START],
        waterLevel: [0, 0, 0, 0],
      }),
    );
    const zeroJson = serializeTile(zero!);
    expect(zeroJson).toContain('"waterLevel":0');
    expect(zeroJson).not.toContain('"waterLevel":null');
    const zeroWritten = JSON.parse(zeroJson) as NeutralForecast;
    if (zeroWritten.geometry.kind !== 'grid') {
      throw new Error('expected a written grid');
    }
    expect(zeroWritten.geometry.samples.flat(2).some((cell) => cell.waterLevel === 0)).toBe(true);
  });

  it('keeps current when sea-mean-deviation is absent and stores waterLevel as null', () => {
    const forecast = convertCurrent(currentCube({ times: [START] }));
    expect(forecast?.geometry.kind).toBe('grid');
    if (forecast?.geometry.kind !== 'grid') {
      return;
    }
    const cells = forecast.geometry.samples.flat(2).filter((cell) => cell.current);
    expect(cells.length).toBeGreaterThan(0);
    expect(cells.every((cell) => cell.waterLevel === null)).toBe(true);
    const json = serializeTile(forecast);
    expect(json).toContain('"current":');
    expect(json).toContain('"waterLevel":null');
    expect(json).not.toContain('"waterLevel":0');
  });

  it('rejects NaN, Infinity and out-of-range values to null without dropping current', () => {
    expect(waterLevelMeters(Number.NaN)).toBeNull();
    expect(waterLevelMeters(Number.POSITIVE_INFINITY)).toBeNull();
    expect(waterLevelMeters(Number.NEGATIVE_INFINITY)).toBeNull();
    expect(waterLevelMeters(5.01)).toBeNull();
    expect(waterLevelMeters(-5.01)).toBeNull();
    expect(waterLevelMeters(5)).toBe(5);
    expect(waterLevelMeters(-5)).toBe(-5);
    expect(waterLevelMeters(null)).toBeNull();

    const mixed = convertCurrent(
      currentCube({
        times: [START, PLUS3],
        waterLevel: [0.35, 0.35, 0.35, 0.35, Number.NaN, Number.POSITIVE_INFINITY, 9.4, -9.4],
      }),
    );
    expect(mixed?.geometry.kind).toBe('grid');
    if (mixed?.geometry.kind !== 'grid') {
      return;
    }
    const cells = mixed.geometry.samples.flat(2);
    expect(cells.some((cell) => cell.current)).toBe(true);
    const levels = filledWaterLevels(mixed);
    expect(levels.length).toBeGreaterThan(0);
    expect(levels.every((level) => level === null || (Number.isFinite(level) && level >= -5 && level <= 5))).toBe(
      true,
    );
    expect(levels.some((level) => level === 0.35)).toBe(true);
    expect(levels.some((level) => level === null)).toBe(true);
    assertNeutralForecast(mixed);

    const missing = convertCurrent(
      currentCube({
        times: [START],
        waterLevel: [null, null, null, null],
      }),
    );
    const missingLevels = filledWaterLevels(missing);
    expect(missingLevels.length).toBeGreaterThan(0);
    expect(missingLevels.every((level) => level === null)).toBe(true);
    expect(serializeTile(missing!)).toContain('"waterLevel":null');
    expect(serializeTile(missing!)).not.toMatch(/"waterLevel":0(?:[,}])/);

    const nan = tile({
      kind: 'grid',
      latitudes: [55],
      longitudes: [10],
      samples: [[[{ current: { directionDegrees: 10, speed: 0.2, unit: 'm/s' }, waterLevel: Number.NaN }]]],
    });
    const infinite = tile({
      kind: 'grid',
      latitudes: [55],
      longitudes: [10],
      samples: [
        [[{ current: { directionDegrees: 10, speed: 0.2, unit: 'm/s' }, waterLevel: Number.POSITIVE_INFINITY }]],
      ],
    });
    expect(() => serializeTile(nan)).toThrow(/not finite/);
    expect(() => serializeTile(infinite)).toThrow(/not finite/);
    expect(() =>
      assertNeutralForecast(
        tile({
          kind: 'grid',
          latitudes: [55],
          longitudes: [10],
          samples: [[[{ current: { directionDegrees: 10, speed: 0.2, unit: 'm/s' }, waterLevel: 5.2 }]]],
        }),
      ),
    ).toThrow(/finite metre amount/);
  });

  it('keeps waterLevel across all 48 h timesteps including +0 and +48', () => {
    const times = hours48();
    const waterLevel = times.flatMap((_, step) => {
      const value = step === 0 ? 0.35 : step === 16 ? -0.42 : step === 8 ? 0 : null;
      return [value, value, value, value];
    });
    const forecast = convertCurrent(currentCube({ times, waterLevel }));
    expect(forecast?.timeAxis).toEqual(times);
    expect(forecast?.timeAxis).toHaveLength(17);
    expect(forecast?.timeAxis[0]).toBe(START);
    expect(forecast?.timeAxis.at(-1)).toBe(PLUS48);
    if (forecast?.geometry.kind !== 'grid') {
      throw new Error('expected a grid');
    }
    forecast.geometry.samples.forEach((step, time) => {
      const cells = step.flat().filter((cell) => cell.current);
      expect(cells.length).toBeGreaterThan(0);
      const expected = time === 0 ? 0.35 : time === 16 ? -0.42 : time === 8 ? 0 : null;
      expect(cells.every((cell) => cell.waterLevel === expected)).toBe(true);
    });
    const json = serializeTile(forecast);
    expect(json).toContain('"waterLevel":0.35');
    expect(json).toContain('"waterLevel":-0.42');
    expect(json).toContain('"waterLevel":0');
    expect(json).toContain('"waterLevel":null');
    assertNeutralForecast(JSON.parse(json) as NeutralForecast);
  });

  it('keeps older wind and current cells readable when waterLevel is omitted', () => {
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
    expect(json).not.toContain('waterLevel');
    assertNeutralForecast(written);
  });

  it('measures gzip size with and without waterLevel', () => {
    const without = serializeTile(sailingCurrentTile(false));
    const withLevel = serializeTile(sailingCurrentTile(true));
    const gzipWithout = gzipSync(without).byteLength;
    const gzipWith = gzipSync(withLevel).byteLength;
    const delta = gzipWith - gzipWithout;
    const tiles = 20;
    const sailingDayDelta = delta * tiles;
    const report = `waterLevel gzip bytes without=${gzipWithout} with=${gzipWith} delta=${delta} sailingDay20=${sailingDayDelta}`;
    expect(withLevel).toContain('"waterLevel":');
    expect(without).not.toContain('waterLevel');
    expect(delta, report).toBeGreaterThan(0);
    expect(sailingDayDelta, report).toBeLessThan(10 * 1024 * 1024);
    console.info(report);
  });
});

describe('DKSS water-level fetch', () => {
  it('asks dkss_idw for current-u,current-v,sea-mean-deviation and writes waterLevel', async () => {
    const outDir = await mkdtemp(path.join(tmpdir(), 'sejl-water-'));
    dirs.push(outDir);
    const idw = tilesFromConfig().find((item) => item.id === 'r0c2');
    expect(idw).toBeTruthy();
    const transport = scriptedHttp({
      onCube: (url) => {
        if (!url.includes('dkss_idw') && !url.includes('dkss_nsbs')) {
          return null;
        }
        const body = coverageBody(url) as {
          ranges: Record<string, { values: number[] }>;
        };
        const level = body.ranges['sea-mean-deviation'];
        if (level) {
          level.values = level.values.map((_, index) => ((index % 5) - 2) * 0.1);
        }
        return jsonResponse(200, body);
      },
    });
    await buildDataset({
      outDir,
      now: NOW,
      tiles: idw ? [idw] : [],
      http: transport.http,
      sleep: async () => undefined,
      pauseMs: 0,
    });
    const idwCubes = transport.calls.filter(
      (url) => url.includes('/cube') && url.includes('dkss_idw') && url.includes('sea-mean-deviation'),
    );
    expect(idwCubes.length).toBeGreaterThan(0);
    expect(idwCubes.every((url) => url.includes('current-u,current-v,sea-mean-deviation'))).toBe(true);
    expect(idwCubes).toHaveLength(1);
    const current = JSON.parse(await readFile(path.join(outDir, 'current', 'r0c2.json'), 'utf8')) as NeutralForecast;
    if (current.geometry.kind !== 'grid') {
      throw new Error('expected a current grid');
    }
    expect(current.timeAxis).toHaveLength(17);
    const cells = current.geometry.samples.flat(2).filter((cell) => cell.current);
    expect(cells.length).toBeGreaterThan(0);
    expect(cells.every((cell) => cell.waterLevel !== undefined)).toBe(true);
    expect(cells.some((cell) => typeof cell.waterLevel === 'number' && cell.waterLevel !== 0)).toBe(true);
    const wind = JSON.parse(await readFile(path.join(outDir, 'wind', 'r0c2.json'), 'utf8')) as NeutralForecast;
    expect(JSON.stringify(wind)).not.toContain('waterLevel');
  });

  it('falls back from dkss_idw to dkss_nsbs and still requests sea-mean-deviation', async () => {
    const outDir = await mkdtemp(path.join(tmpdir(), 'sejl-water-fallback-'));
    dirs.push(outDir);
    const idw = tilesFromConfig().find((item) => item.id === 'r0c2');
    expect(idw).toBeTruthy();
    const calls: string[] = [];
    await buildDataset({
      outDir,
      now: NOW,
      tiles: idw ? [idw] : [],
      pauseMs: 0,
      sleep: async () => undefined,
      http: (url) => {
        calls.push(url);
        if (url.includes('/instances') && !url.includes('/cube')) {
          return Promise.resolve(jsonResponse(200, { instances: [{ id: '2026-11-25T150000Z' }] }));
        }
        if (url.includes('/cube') && url.includes('dkss_idw')) {
          return Promise.resolve(jsonResponse(400, { message: 'idw unavailable' }));
        }
        const body = coverageBody(url) as {
          ranges: Record<string, { values: number[] }>;
        };
        const level = body.ranges['sea-mean-deviation'];
        if (level) {
          level.values = level.values.map(() => -0.42);
        }
        return Promise.resolve(jsonResponse(200, body));
      },
    });
    expect(calls.some((url) => url.includes('dkss_idw') && url.includes('sea-mean-deviation'))).toBe(true);
    expect(
      calls.some(
        (url) =>
          url.includes('/cube') &&
          url.includes('dkss_nsbs') &&
          url.includes('current-u,current-v,sea-mean-deviation'),
      ),
    ).toBe(true);
    const current = JSON.parse(await readFile(path.join(outDir, 'current', 'r0c2.json'), 'utf8')) as NeutralForecast;
    if (current.geometry.kind !== 'grid') {
      throw new Error('expected a current grid');
    }
    expect(current.model).toBe('dkss_nsbs');
    const cells = current.geometry.samples.flat(2).filter((cell) => cell.current);
    expect(cells.length).toBeGreaterThan(0);
    expect(cells.every((cell) => cell.waterLevel === -0.42)).toBe(true);
  });

  it('returns current without error when fallback sea-mean-deviation is missing', async () => {
    const outDir = await mkdtemp(path.join(tmpdir(), 'sejl-water-missing-'));
    dirs.push(outDir);
    const idw = tilesFromConfig().find((item) => item.id === 'r0c2');
    expect(idw).toBeTruthy();
    await buildDataset({
      outDir,
      now: NOW,
      tiles: idw ? [idw] : [],
      pauseMs: 0,
      sleep: async () => undefined,
      http: (url) => {
        if (url.includes('/instances') && !url.includes('/cube')) {
          return Promise.resolve(jsonResponse(200, { instances: [{ id: '2026-11-25T150000Z' }] }));
        }
        if (url.includes('/cube') && url.includes('dkss_idw')) {
          return Promise.resolve(jsonResponse(400, { message: 'idw unavailable' }));
        }
        if (url.includes('sea-mean-deviation')) {
          return Promise.resolve(jsonResponse(400, { message: 'unknown parameter' }));
        }
        return Promise.resolve(jsonResponse(200, coverageBody(url)));
      },
    });
    const current = JSON.parse(await readFile(path.join(outDir, 'current', 'r0c2.json'), 'utf8')) as NeutralForecast;
    if (current.geometry.kind !== 'grid') {
      throw new Error('expected a current grid');
    }
    const cells = current.geometry.samples.flat(2).filter((cell) => cell.current);
    expect(cells.length).toBeGreaterThan(0);
    expect(cells.every((cell) => cell.waterLevel === null)).toBe(true);
    expect(JSON.stringify(current)).toContain('"waterLevel":null');
    expect(JSON.stringify(current)).not.toMatch(/"waterLevel":0(?:[,}])/);
  });

  it('still publishes current when the sea-mean-deviation cube fails on the preferred model', async () => {
    const outDir = await mkdtemp(path.join(tmpdir(), 'sejl-water-param-'));
    dirs.push(outDir);
    const nsbs = tilesFromConfig().find((item) => item.id === 'r0c0');
    expect(nsbs).toBeTruthy();
    const calls: string[] = [];
    await buildDataset({
      outDir,
      now: NOW,
      tiles: nsbs ? [nsbs] : [],
      pauseMs: 0,
      sleep: async () => undefined,
      http: (url) => {
        calls.push(url);
        if (url.includes('/instances') && !url.includes('/cube')) {
          return Promise.resolve(jsonResponse(200, { instances: [{ id: '2026-11-25T150000Z' }] }));
        }
        if (url.includes('sea-mean-deviation')) {
          return Promise.resolve(jsonResponse(400, { message: 'unknown parameter' }));
        }
        return Promise.resolve(jsonResponse(200, coverageBody(url)));
      },
    });
    expect(calls.some((url) => url.includes('sea-mean-deviation'))).toBe(true);
    expect(
      calls.some(
        (url) =>
          url.includes('/cube') &&
          url.includes('current-u,current-v') &&
          !url.includes('sea-mean-deviation'),
      ),
    ).toBe(true);
    const current = JSON.parse(await readFile(path.join(outDir, 'current', 'r0c0.json'), 'utf8')) as NeutralForecast;
    if (current.geometry.kind !== 'grid') {
      throw new Error('expected a current grid');
    }
    const cells = current.geometry.samples.flat(2).filter((cell) => cell.current);
    expect(cells.length).toBeGreaterThan(0);
    expect(cells.every((cell) => cell.waterLevel === null)).toBe(true);
  });

  it('reuses a previous current tile that has no waterLevel field', async () => {
    const outDir = await mkdtemp(path.join(tmpdir(), 'sejl-water-reuse-'));
    dirs.push(outDir);
    const previousBody = serializeTile(
      tile({
        kind: 'grid',
        latitudes: [55.1],
        longitudes: [10.1],
        samples: [[[{ current: { directionDegrees: 90, speed: 0.2, unit: 'm/s' } }]]],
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
        if (url.includes('/cube') && (url.includes('dkss_idw') || url.includes('dkss_nsbs'))) {
          return Promise.resolve(jsonResponse(500, { message: 'down' }));
        }
        return Promise.resolve(jsonResponse(200, coverageBody(url)));
      },
      previous: {
        getTile: (id, kind) =>
          Promise.resolve(
            kind === 'current'
              ? {
                  id,
                  kind,
                  bbox: { west: 10, south: 55, east: 12, north: 57 },
                  file: 'current/r0c0.json',
                  bytes: encoded.byteLength,
                  sha256: 'unused',
                  model: 'dkss_nsbs',
                  modelRunAt: '2026-11-24T00:00:00.000Z',
                  body: encoded,
                }
              : null,
          ),
      },
    });
    const reused = await readFile(path.join(outDir, 'current', 'r0c0.json'), 'utf8');
    expect(reused).toBe(previousBody);
    expect(reused).toContain('"current":');
    expect(reused).not.toContain('waterLevel');
  });
});
