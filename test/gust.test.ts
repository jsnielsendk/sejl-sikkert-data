import { gzipSync } from 'node:zlib';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { parseCoverage } from '../src/app/coverage';
import { forecastFromCoverage } from '../src/app/convert';
import type { ForecastSample, NeutralForecast } from '../src/app/types';
import { assertNeutralForecast } from '../src/app/validate';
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
  gust?: Array<number | null>;
  precipitation?: Array<number | null>;
}): unknown {
  const values = input.times.flatMap(() => [0, 2, 0, 2]);
  const ranges: Record<string, unknown> = {
    'wind-10m-u': { shape: [input.times.length, 2, 2], values },
    'wind-10m-v': { shape: [input.times.length, 2, 2], values: values.map(() => 1) },
  };
  if (input.gust) {
    ranges['gust-wind-speed-10m'] = {
      shape: [input.times.length, 2, 2],
      values: input.gust,
    };
  }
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

function filledGust(forecast: NeutralForecast | null): number[] {
  if (forecast?.geometry.kind !== 'grid') {
    throw new Error('expected a grid');
  }
  return forecast.geometry.samples.flatMap((step) =>
    step.flatMap((row) => row.flatMap((cell) => (cell.wind?.gustSpeed !== undefined ? [cell.wind.gustSpeed] : []))),
  );
}

function sailingTile(options: { precipitation: boolean; gust: boolean }): NeutralForecast {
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
            if (options.gust && sample.wind) {
              sample.wind.gustSpeed = 4 + ((time * 2 + y + x) % 13) * 0.1;
            }
            if (options.precipitation) {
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

describe('gust-wind-speed-10m conversion and packing', () => {
  it('packs gust-wind-speed-10m onto wind.gustSpeed and rounds to 0.1 m/s', () => {
    const forecast = convertWind(
      windCube({
        times: [START, PLUS3],
        gust: [5.14, 5.14, 5.14, 5.14, 8.26, 8.26, 8.26, 8.26],
      }),
    );
    const gusts = filledGust(forecast);
    expect(gusts.length).toBeGreaterThan(0);
    expect(Math.max(...gusts)).toBeCloseTo(8.26, 6);
    expect(forecast?.geometry.kind).toBe('grid');
    if (forecast?.geometry.kind !== 'grid') {
      return;
    }
    expect(forecast.geometry.samples.flat(2).some((cell) => cell.wind)).toBe(true);
    assertNeutralForecast(forecast);

    const json = serializeTile(forecast);
    expect(json).toContain('"gustSpeed":5.1');
    expect(json).toContain('"gustSpeed":8.3');
    const written = JSON.parse(json) as NeutralForecast;
    if (written.geometry.kind !== 'grid') {
      throw new Error('expected a written grid');
    }
    expect(written.geometry.samples[0]?.[0]?.[0]?.wind?.gustSpeed).toBe(5.1);
    expect(written.geometry.samples[1]?.flat().some((cell) => cell.wind?.gustSpeed === 8.3)).toBe(true);
  });

  it('keeps wind when gust is absent and omits gustSpeed from the tile', () => {
    const forecast = convertWind(windCube({ times: [START] }));
    expect(forecast?.geometry.kind).toBe('grid');
    if (forecast?.geometry.kind !== 'grid') {
      return;
    }
    expect(forecast.geometry.samples.flat(2).some((cell) => cell.wind)).toBe(true);
    expect(forecast.geometry.samples.flat(2).some((cell) => cell.wind?.gustSpeed !== undefined)).toBe(false);
    const json = serializeTile(forecast);
    expect(json).toContain('"wind":');
    expect(json).not.toContain('gustSpeed');
  });

  it('rejects non-finite and negative gust values without dropping wind or precipitation', () => {
    const mixed = convertWind(
      windCube({
        times: [START],
        gust: [6.2, -1, Number.NaN, Number.POSITIVE_INFINITY],
        precipitation: [1, 1, 1, 1],
      }),
    );
    expect(mixed?.geometry.kind).toBe('grid');
    if (mixed?.geometry.kind !== 'grid') {
      return;
    }
    const cells = mixed.geometry.samples.flat(2);
    expect(cells.some((cell) => cell.wind)).toBe(true);
    expect(cells.some((cell) => cell.precipitation)).toBe(true);
    const gusts = filledGust(mixed);
    expect(gusts.length).toBeGreaterThan(0);
    expect(gusts.every((gust) => Number.isFinite(gust) && gust >= 0)).toBe(true);
    expect(gusts.some((gust) => gust === 6.2)).toBe(true);
    assertNeutralForecast(mixed);

    const rounded = serializeTile(
      tile({
        kind: 'grid',
        latitudes: [55],
        longitudes: [10],
        samples: [
          [
            [
              {
                wind: { directionDegrees: 10, speed: 3, unit: 'm/s', gustSpeed: 4.14 },
              },
            ],
          ],
        ],
      }),
    );
    expect(rounded).toContain('"gustSpeed":4.1');

    const nan = tile({
      kind: 'grid',
      latitudes: [55],
      longitudes: [10],
      samples: [[[{ wind: { directionDegrees: 10, speed: 3, unit: 'm/s', gustSpeed: Number.NaN } }]]],
    });
    const infinite = tile({
      kind: 'grid',
      latitudes: [55],
      longitudes: [10],
      samples: [
        [[{ wind: { directionDegrees: 10, speed: 3, unit: 'm/s', gustSpeed: Number.POSITIVE_INFINITY } }]],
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
          samples: [[[{ wind: { directionDegrees: 10, speed: 3, unit: 'm/s', gustSpeed: -0.2 } }]]],
        }),
      ),
    ).toThrow(/finite number/);
  });

  it('keeps older wind and current cells readable when gustSpeed is omitted', () => {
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
    expect(json).not.toContain('gustSpeed');
  });

  it('measures gzip size with and without precipitation and gust for AC-28', () => {
    const without = serializeTile(sailingTile({ precipitation: false, gust: false }));
    const precipOnly = serializeTile(sailingTile({ precipitation: true, gust: false }));
    const precipAndGust = serializeTile(sailingTile({ precipitation: true, gust: true }));
    const gzipWithout = gzipSync(without).byteLength;
    const gzipPrecip = gzipSync(precipOnly).byteLength;
    const gzipBoth = gzipSync(precipAndGust).byteLength;
    const precipDelta = gzipPrecip - gzipWithout;
    const gustDelta = gzipBoth - gzipPrecip;
    const bothDelta = gzipBoth - gzipWithout;
    const tiles = 20;
    const sailingDayBoth = gzipBoth * tiles;
    const sailingDayDelta = bothDelta * tiles;
    const report = [
      `AC-28 gzip bytes without=${gzipWithout}`,
      `precipOnly=${gzipPrecip}`,
      `precipAndGust=${gzipBoth}`,
      `precipDelta=${precipDelta}`,
      `gustDelta=${gustDelta}`,
      `bothDelta=${bothDelta}`,
      `sailingDay20Tiles=${sailingDayBoth}`,
      `sailingDay20Delta=${sailingDayDelta}`,
    ].join(' ');
    expect(without).not.toContain('precipitation');
    expect(without).not.toContain('gustSpeed');
    expect(precipOnly).toContain('"precipitation":');
    expect(precipOnly).not.toContain('gustSpeed');
    expect(precipAndGust).toContain('"precipitation":');
    expect(precipAndGust).toContain('"gustSpeed":');
    expect(precipDelta, report).toBeGreaterThan(0);
    expect(gustDelta, report).toBeGreaterThan(0);
    expect(sailingDayBoth, report).toBeLessThan(10 * 1024 * 1024);
    expect(sailingDayDelta, report).toBeLessThan(10 * 1024 * 1024);
    console.info(report);
  });
});

describe('HARMONIE gust fetch', () => {
  it('asks for total-precipitation and gust-wind-speed-10m and writes gustSpeed on the published tile', async () => {
    const outDir = await mkdtemp(path.join(tmpdir(), 'sejl-gust-'));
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
        const gust = body.ranges['gust-wind-speed-10m'];
        if (gust) {
          gust.values = gust.values.map((_, index) => 4 + (index % 7) * 0.3);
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
    expect(
      transport.calls.some(
        (url) => url.includes('total-precipitation') && url.includes('gust-wind-speed-10m'),
      ),
    ).toBe(true);
    const wind = JSON.parse(await readFile(path.join(outDir, 'wind', 'r0c0.json'), 'utf8')) as NeutralForecast;
    if (wind.geometry.kind !== 'grid') {
      throw new Error('expected a wind grid');
    }
    const gusts = wind.geometry.samples.flat(2).flatMap((cell) =>
      cell.wind?.gustSpeed !== undefined ? [cell.wind.gustSpeed] : [],
    );
    expect(gusts.length).toBeGreaterThan(0);
    expect(Math.max(...gusts)).toBeGreaterThan(0);
    expect(wind.geometry.samples.flat(2).some((cell) => cell.precipitation)).toBe(true);
    const current = JSON.parse(await readFile(path.join(outDir, 'current', 'r0c0.json'), 'utf8')) as NeutralForecast;
    if (current.geometry.kind !== 'grid') {
      throw new Error('expected a current grid');
    }
    expect(current.geometry.samples.flat(2).some((cell) => cell.current)).toBe(true);
    expect(current.geometry.samples.flat(2).some((cell) => cell.wind?.gustSpeed !== undefined)).toBe(false);
    expect(JSON.stringify(current)).not.toContain('gustSpeed');
  });

  it('still publishes wind, precipitation and current when the gust cube fails', async () => {
    const outDir = await mkdtemp(path.join(tmpdir(), 'sejl-gust-fail-'));
    dirs.push(outDir);
    const calls: string[] = [];
    await buildDataset({
      outDir,
      now: NOW,
      tiles: [{ id: 'r0c0', bbox: { west: 10, south: 55, east: 12, north: 57 } }],
      pauseMs: 0,
      sleep: async () => undefined,
      http: (url) => {
        calls.push(url);
        if (url.includes('/instances') && !url.includes('/cube')) {
          return Promise.resolve(jsonResponse(200, { instances: [{ id: '2026-11-25T150000Z' }] }));
        }
        if (url.includes('gust-wind-speed-10m')) {
          return Promise.resolve(jsonResponse(400, { message: 'unknown parameter' }));
        }
        const body = coverageBody(url) as {
          ranges: Record<string, { values: number[] }>;
        };
        const precip = body.ranges['total-precipitation'];
        if (precip) {
          precip.values = precip.values.map((_, index) => Math.floor(index / 9) * 0.5);
        }
        return Promise.resolve(jsonResponse(200, body));
      },
    });
    expect(calls.some((url) => url.includes('gust-wind-speed-10m'))).toBe(true);
    expect(
      calls.some((url) => url.includes('total-precipitation') && !url.includes('gust-wind-speed-10m')),
    ).toBe(true);
    const wind = JSON.parse(await readFile(path.join(outDir, 'wind', 'r0c0.json'), 'utf8')) as NeutralForecast;
    if (wind.geometry.kind !== 'grid') {
      throw new Error('expected a wind grid');
    }
    expect(wind.geometry.samples.flat(2).some((cell) => cell.wind)).toBe(true);
    expect(wind.geometry.samples.flat(2).some((cell) => cell.precipitation)).toBe(true);
    expect(wind.geometry.samples.flat(2).some((cell) => cell.wind?.gustSpeed !== undefined)).toBe(false);
    const current = JSON.parse(await readFile(path.join(outDir, 'current', 'r0c0.json'), 'utf8')) as NeutralForecast;
    if (current.geometry.kind !== 'grid') {
      throw new Error('expected a current grid');
    }
    expect(current.geometry.samples.flat(2).some((cell) => cell.current)).toBe(true);
    expect(JSON.stringify(current)).not.toContain('gustSpeed');
  });

  it('reuses a previous wind tile that has no gustSpeed field', async () => {
    const outDir = await mkdtemp(path.join(tmpdir(), 'sejl-gust-reuse-'));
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
    expect(reused).not.toContain('gustSpeed');
    const current = JSON.parse(await readFile(path.join(outDir, 'current', 'r0c0.json'), 'utf8')) as NeutralForecast;
    if (current.geometry.kind !== 'grid') {
      throw new Error('expected a current grid');
    }
    expect(current.geometry.samples.flat(2).some((cell) => cell.current)).toBe(true);
    expect(JSON.stringify(current)).not.toContain('gustSpeed');
  });
});
