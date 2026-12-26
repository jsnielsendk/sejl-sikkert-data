import { gzipSync } from 'node:zlib';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { parseCoverage } from '../src/app/coverage';
import {
  currentComponentMs,
  currentUvMs,
  diveForecastFromCoverage,
  pickBottomLayer,
  waterTempC,
} from '../src/dive/convert';
import {
  AC28_SAILING_DAY_BYTES,
  CURRENT_SPEED_MAX_MS,
  DIVE_CUBE_WINDOW_HOURS,
  IDW_BOTTOM_LADDER_M,
  NSBS_BOTTOM_LADDER_M,
  assertDiveCoverage,
  diveCubeParameterName,
  diveCubeParameters,
  namedDepthMapping,
  splitForecastWindow,
} from '../src/dive/mapping';
import {
  DATA_ATTRIBUTION,
  DIVE_MAX_CONSECUTIVE_FAILURES,
  DIVE_PHASE_MAX_MS,
  DKSS_IDW_COLLECTION,
  DKSS_NSBS_COLLECTION,
  diveMaxConsecutiveFailuresFromEnv,
  divePhaseMaxMsFromEnv,
  tilesFromConfig,
} from '../src/config';
import { serializeDiveTile } from '../src/dive/serialize';
import { buildDataset } from '../src/pipeline';
import { coverageBody, jsonResponse, scriptedHttp } from './support';

const NOW = new Date('2026-11-25T18:20:00.000Z');
const START = '2026-11-25T18:00:00Z';
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function hours48(): string[] {
  return Array.from({ length: 17 }, (_, step) =>
    new Date(Date.parse(START) + step * 3 * 60 * 60 * 1000).toISOString().replace('.000Z', 'Z'),
  );
}

function cube(input: {
  collection: string;
  times?: string[];
  values: Record<string, Array<number | null>>;
}): unknown {
  const times = input.times ?? [START];
  const ranges: Record<string, unknown> = {};
  for (const [name, series] of Object.entries(input.values)) {
    ranges[name] = { shape: [times.length, 2, 2], values: series };
  }
  return {
    type: 'Coverage',
    domain: {
      type: 'Domain',
      axes: {
        t: { values: times },
        x: { values: [10.75, 10.76] },
        y: { values: [54.45, 54.46] },
      },
    },
    ranges,
  };
}

function convert(raw: unknown, collection: string) {
  const grid = parseCoverage(raw);
  return diveForecastFromCoverage({
    grid: grid!,
    collection,
    regionId: 'dk',
    model: collection,
    modelRunAt: NOW.toISOString(),
    fetchedAt: NOW.toISOString(),
    earliestMs: Date.parse(START),
    latestMs: Date.parse(START) + 48 * 60 * 60 * 1000,
    bounds: { west: 10.7, south: 54.4, east: 12.3, north: 55.35 },
    steps: hours48(),
    license: 'CC BY 4.0',
    licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
    attribution: DATA_ATTRIBUTION,
  });
}

function filled(value: number | null): Array<number | null> {
  return [value, value, value, value];
}

function sailingDiveTile() {
  const times = hours48();
  const latitudes = Array.from({ length: 10 }, (_, index) => 55.4 + index * 0.09);
  const longitudes = Array.from({ length: 10 }, (_, index) => 10.1 + index * 0.16);
  return {
    regionId: 'dk',
    providerId: 'dmi-edr',
    model: 'dkss_idw',
    modelRunAt: '2026-11-25T15:00:00.000Z',
    fetchedAt: '2026-11-25T18:00:00.000Z',
    expiresAt: '2026-11-27T21:00:00Z',
    license: 'CC BY 4.0',
    licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
    attribution: DATA_ATTRIBUTION,
    timeAxis: times,
    depthLevels: ['surface', '5m', '10m', 'bottom'] as const,
    geometry: {
      kind: 'grid' as const,
      latitudes,
      longitudes,
      samples: times.map((_, time) =>
        latitudes.map((_, y) =>
          longitudes.map((__, x) => {
            const speed = 0.1 + ((time + y + x) % 9) * 0.03;
            const directionDegrees = (time * 17 + y * 11 + x * 7) % 360;
            const waterTempC = 4 + ((time + y + x) % 8) * 0.3;
            const current = { directionDegrees, speed, unit: 'm/s' as const };
            return {
              surface: { current, waterTempC },
              '5m': { current, waterTempC: waterTempC - 0.2 },
              '10m': { current, waterTempC: waterTempC - 0.4 },
              bottom: { current, waterTempC: waterTempC - 0.6, bottomDepthM: 14 + ((y + x) % 5) },
            };
          }),
        ),
      ),
    },
  };
}

describe('dive depth mapping', () => {
  it('maps dkss_idw to exact 5 m and 10 m parameters', () => {
    const mapping = namedDepthMapping(DKSS_IDW_COLLECTION);
    expect(mapping.surface).toMatchObject({
      u: 'current-u',
      v: 'current-v',
      temp: 'water-temperature',
      depthM: 0,
    });
    expect(mapping['5m']).toMatchObject({
      u: 'current-5m-u',
      v: 'current-5m-v',
      temp: 'water-temperature-5m',
      depthM: 5,
      packedDepthM: 5,
    });
    expect(mapping['10m']).toMatchObject({
      u: 'current-10m-u',
      v: 'current-10m-v',
      temp: 'water-temperature-10m',
      depthM: 10,
      packedDepthM: 10,
    });
    expect(diveCubeParameterName(DKSS_IDW_COLLECTION)).toContain('current-5m-u');
    expect(diveCubeParameterName(DKSS_IDW_COLLECTION)).toContain('water-temperature-10m');
    expect(diveCubeParameterName(DKSS_IDW_COLLECTION)).not.toContain('current-4m-u');
    expect([...IDW_BOTTOM_LADDER_M]).toEqual([1, 3, 5, 8, 10, 14, 20, 25, 31, 41, 55, 75]);
  });

  it('maps dkss_nsbs 4 m to packed 5 m and 9 m to packed 10 m', () => {
    const mapping = namedDepthMapping(DKSS_NSBS_COLLECTION);
    expect(mapping['5m']).toMatchObject({
      u: 'current-4m-u',
      v: 'current-4m-v',
      temp: 'water-temperature-4m',
      depthM: 4,
      packedDepthM: 5,
    });
    expect(mapping['10m']).toMatchObject({
      u: 'current-9m-u',
      v: 'current-9m-v',
      temp: 'water-temperature-9m',
      depthM: 9,
      packedDepthM: 10,
    });
    const names = diveCubeParameters(DKSS_NSBS_COLLECTION);
    expect(names).toContain('current-4m-u');
    expect(names).toContain('current-9m-v');
    expect(names).not.toContain('current-5m-u');
    expect(names).not.toContain('current-10m-u');
    expect([...NSBS_BOTTOM_LADDER_M]).toEqual([4, 9, 15, 21, 31, 41, 55, 75, 113, 225, 525]);
  });

  it('splits the 48 h window into 12 h cubes so DMI stays under 1000 step-parameters', () => {
    const start = new Date(START);
    const end = new Date(Date.parse(START) + 48 * 60 * 60 * 1000);
    const chunks = splitForecastWindow(start, end);
    expect(DIVE_CUBE_WINDOW_HOURS).toBe(12);
    expect(chunks).toHaveLength(4);
    expect(chunks[0]?.start.toISOString()).toBe(start.toISOString());
    expect(chunks.at(-1)?.end.toISOString()).toBe(end.toISOString());
    const idwParams = diveCubeParameters(DKSS_IDW_COLLECTION).length;
    expect(idwParams * 13).toBeLessThan(1000);
  });
});

describe('bottom selection', () => {
  it('picks the deepest valid u/v/temp layer, including shallow and land cells', () => {
    expect(
      pickBottomLayer([
        { depthM: 0, u: 0.2, v: 0.1, tempC: 8.1 },
        { depthM: 5, u: 0.1, v: 0.0, tempC: 7.4 },
        { depthM: 10, u: 0.05, v: -0.02, tempC: 6.8 },
        { depthM: 20, u: null, v: null, tempC: null },
      ]),
    ).toEqual({ depthM: 10, u: 0.05, v: -0.02, tempC: 6.8 });

    expect(
      pickBottomLayer([
        { depthM: 0, u: 0.3, v: 0.1, tempC: 9.2 },
        { depthM: 3, u: 0.2, v: 0.0, tempC: 8.8 },
        { depthM: 5, u: null, v: null, tempC: null },
        { depthM: 10, u: null, v: null, tempC: null },
      ]),
    ).toEqual({ depthM: 3, u: 0.2, v: 0, tempC: 8.8 });

    expect(
      pickBottomLayer([
        { depthM: 0, u: 0.12, v: -0.04, tempC: 7.5 },
        { depthM: 5, u: null, v: null, tempC: null },
        { depthM: 10, u: null, v: null, tempC: null },
      ]),
    ).toEqual({ depthM: 0, u: 0.12, v: -0.04, tempC: 7.5 });

    expect(
      pickBottomLayer([
        { depthM: 0, u: null, v: null, tempC: null },
        { depthM: 5, u: null, v: null, tempC: null },
        { depthM: 10, u: null, v: null, tempC: null },
      ]),
    ).toBeNull();
  });

  it('rejects non-finite temperatures and keeps 0 °C', () => {
    expect(waterTempC(0)).toBe(0);
    expect(waterTempC(8.26)).toBe(8.26);
    expect(waterTempC(Number.NaN)).toBeNull();
    expect(waterTempC(41)).toBeNull();
  });

  it('rejects current fill values above the 10 m/s plausibility bound', () => {
    expect(CURRENT_SPEED_MAX_MS).toBe(10);
    expect(currentComponentMs(0)).toBe(0);
    expect(currentComponentMs(-10)).toBe(-10);
    expect(currentComponentMs(10)).toBe(10);
    expect(currentComponentMs(10.01)).toBeNull();
    expect(currentComponentMs(-10.01)).toBeNull();
    expect(currentComponentMs(999)).toBeNull();
    expect(currentComponentMs(1e20)).toBeNull();
    expect(currentUvMs(8, 8)).toBeNull();
    expect(currentUvMs(6, 8)).toEqual({ u: 6, v: 8 });
    expect(
      pickBottomLayer([
        { depthM: 0, u: 0.2, v: 0.1, tempC: 8.1 },
        { depthM: 10, u: 999, v: 0.0, tempC: 6.8 },
      ]),
    ).toEqual({ depthM: 0, u: 0.2, v: 0.1, tempC: 8.1 });
  });
});

describe('dive conversion', () => {
  it('packs idw surface, exact 5 m and 10 m, and bottom depth on the same cell', () => {
    const forecast = convert(
      cube({
        collection: DKSS_IDW_COLLECTION,
        values: {
          'current-u': filled(0.3),
          'current-v': filled(0.4),
          'water-temperature': filled(8.26),
          'current-5m-u': filled(0.1),
          'current-5m-v': filled(0.0),
          'water-temperature-5m': filled(7.44),
          'current-10m-u': filled(0.0),
          'current-10m-v': filled(-0.2),
          'water-temperature-10m': filled(6.81),
          'current-1m-u': filled(0.25),
          'current-1m-v': filled(0.35),
          'water-temperature-1m': filled(8.0),
          'current-20m-u': filled(0.02),
          'current-20m-v': filled(-0.01),
          'water-temperature-20m': filled(6.2),
        },
      }),
      DKSS_IDW_COLLECTION,
    );
    const cell = forecast.geometry.samples[0]?.[0]?.[0];
    expect(cell?.surface?.waterTempC).toBe(8.26);
    expect(cell?.['5m']?.current.speed).toBeCloseTo(0.1, 6);
    expect(cell?.['10m']?.waterTempC).toBe(6.81);
    expect(cell?.bottom?.bottomDepthM).toBe(20);
    expect(cell?.bottom?.waterTempC).toBe(6.2);
    expect(forecast.timeAxis).toHaveLength(17);
    expect(forecast.geometry.latitudes).toHaveLength(10);
    expect(forecast.geometry.longitudes).toHaveLength(10);
  });

  it('reads nsbs 4 m and 9 m into packed 5 m and 10 m', () => {
    const forecast = convert(
      cube({
        collection: DKSS_NSBS_COLLECTION,
        values: {
          'current-u': filled(0.2),
          'current-v': filled(0.1),
          'water-temperature': filled(9.1),
          'current-4m-u': filled(0.05),
          'current-4m-v': filled(0.12),
          'water-temperature-4m': filled(8.7),
          'current-9m-u': filled(-0.03),
          'current-9m-v': filled(0.04),
          'water-temperature-9m': filled(8.2),
        },
      }),
      DKSS_NSBS_COLLECTION,
    );
    const cell = forecast.geometry.samples[0]?.find((row) => row.some((item) => item.surface))?.[0];
    const packed = forecast.geometry.samples[0]?.flat().find((item) => item['5m'] || item.surface);
    expect(packed?.['5m']?.waterTempC).toBe(8.7);
    expect(packed?.['10m']?.waterTempC).toBe(8.2);
    expect(packed?.bottom?.bottomDepthM).toBe(9);
    expect(cell === undefined || packed).toBeTruthy();
  });

  it('keeps shallow cells without 5 m or 10 m and leaves land cells empty', () => {
    const forecast = convert(
      cube({
        collection: DKSS_IDW_COLLECTION,
        values: {
          'current-u': [0.2, null, 0.2, null],
          'current-v': [0.1, null, 0.1, null],
          'water-temperature': [7.5, null, 7.5, null],
          'current-1m-u': [0.15, null, 0.15, null],
          'current-1m-v': [0.05, null, 0.05, null],
          'water-temperature-1m': [7.2, null, 7.2, null],
          'current-5m-u': filled(null),
          'current-5m-v': filled(null),
          'water-temperature-5m': filled(null),
          'current-10m-u': filled(null),
          'current-10m-v': filled(null),
          'water-temperature-10m': filled(null),
        },
      }),
      DKSS_IDW_COLLECTION,
    );
    const cells = forecast.geometry.samples[0]?.flat() ?? [];
    const wet = cells.filter((cell) => cell.surface);
    const dry = cells.filter((cell) => !cell.surface && !cell.bottom);
    expect(wet.length).toBeGreaterThan(0);
    expect(wet.every((cell) => cell['5m'] === undefined && cell['10m'] === undefined)).toBe(true);
    expect(wet.every((cell) => cell.bottom?.bottomDepthM === 1)).toBe(true);
    expect(dry.length).toBeGreaterThan(0);
    expect(dry.every((cell) => Object.keys(cell).length === 0)).toBe(true);
  });

  it('drops cells whose u or v is a fill value above 10 m/s', () => {
    const forecast = convert(
      cube({
        collection: DKSS_IDW_COLLECTION,
        values: {
          'current-u': filled(999),
          'current-v': filled(0.1),
          'water-temperature': filled(8.26),
          'current-5m-u': filled(0.1),
          'current-5m-v': filled(0.0),
          'water-temperature-5m': filled(7.44),
        },
      }),
      DKSS_IDW_COLLECTION,
    );
    const cells = forecast.geometry.samples[0]?.flat() ?? [];
    expect(cells.every((cell) => cell.surface === undefined)).toBe(true);
    expect(cells.some((cell) => cell['5m'] !== undefined)).toBe(true);
  });
});

describe('dive coverage validation', () => {
  it('accepts a complete cube, including all-null land values', () => {
    const values: Record<string, Array<number | null>> = {};
    for (const name of diveCubeParameters(DKSS_IDW_COLLECTION)) {
      values[name] = filled(null);
    }
    values['current-u'] = filled(0.2);
    const grid = parseCoverage(
      cube({
        collection: DKSS_IDW_COLLECTION,
        values,
      }),
    );
    expect(() => assertDiveCoverage(grid!, DKSS_IDW_COLLECTION)).not.toThrow();
  });

  it('rejects empty ranges and missing depth parameters', () => {
    const empty = parseCoverage({
      type: 'Coverage',
      domain: {
        type: 'Domain',
        axes: {
          t: { values: [START] },
          x: { values: [10.75, 10.76] },
          y: { values: [54.45, 54.46] },
        },
      },
      ranges: {},
    });
    expect(() => assertDiveCoverage(empty!, DKSS_IDW_COLLECTION)).toThrow(/empty ranges/);

    const partial = parseCoverage(
      cube({
        collection: DKSS_IDW_COLLECTION,
        values: {
          'current-u': filled(0.2),
          'current-v': filled(0.1),
          'water-temperature': filled(8),
        },
      }),
    );
    expect(() => assertDiveCoverage(partial!, DKSS_IDW_COLLECTION)).toThrow(/missing parameters/);
  });
});

describe('dive packing and isolation', () => {
  it('writes separate dive tiles and leaves weather tiles and manifest untouched by dive fields', async () => {
    const outDir = await mkdtemp(path.join(tmpdir(), 'sejl-dive-'));
    dirs.push(outDir);
    const tile = tilesFromConfig().find((item) => item.id === 'r0c2');
    const transport = scriptedHttp();
    await buildDataset({
      outDir,
      now: NOW,
      tiles: tile ? [tile] : [],
      http: transport.http,
      sleep: async () => undefined,
      pauseMs: 0,
    });
    const weatherManifest = JSON.parse(await readFile(path.join(outDir, 'manifest.json'), 'utf8')) as {
      tiles: { kind: string; file: string }[];
    };
    expect(weatherManifest.tiles.every((entry) => entry.kind === 'wind' || entry.kind === 'current')).toBe(
      true,
    );
    expect(weatherManifest.tiles.every((entry) => !entry.file.startsWith('dive/'))).toBe(true);
    const current = await readFile(path.join(outDir, 'current', 'r0c2.json'), 'utf8');
    const wind = await readFile(path.join(outDir, 'wind', 'r0c2.json'), 'utf8');
    expect(current).not.toContain('waterTempC');
    expect(current).not.toContain('bottomDepthM');
    expect(wind).not.toContain('waterTempC');
    expect(existsSync(path.join(outDir, 'dive', 'r0c2.json'))).toBe(true);
    expect(existsSync(path.join(outDir, 'dive', 'manifest.json'))).toBe(true);
    const diveManifest = JSON.parse(await readFile(path.join(outDir, 'dive', 'manifest.json'), 'utf8')) as {
      mapping: { dkss_idw: { '5m': { sourceDepthM: number } }; dkss_nsbs: { '5m': { sourceDepthM: number } } };
      tiles: { file: string; kind: string }[];
    };
    expect(diveManifest.mapping.dkss_idw['5m'].sourceDepthM).toBe(5);
    expect(diveManifest.mapping.dkss_nsbs['5m'].sourceDepthM).toBe(4);
    expect(diveManifest.tiles[0]?.file).toBe('dive/r0c2.json');
    const dive = JSON.parse(await readFile(path.join(outDir, 'dive', 'r0c2.json'), 'utf8')) as {
      depthLevels: string[];
      geometry: { samples: { surface?: { waterTempC?: number } }[][][] };
    };
    expect(dive.depthLevels).toEqual(['surface', '5m', '10m', 'bottom']);
    expect(dive.geometry.samples[0]?.flat().some((cell) => cell.surface?.waterTempC !== undefined)).toBe(true);
    const diveCubes = transport.calls.filter((url) => url.includes('/cube') && url.includes('water-temperature'));
    expect(diveCubes.length).toBeGreaterThan(0);
    expect(diveCubes.every((url) => url.includes('current-5m-u') || url.includes('current-4m-u'))).toBe(true);
    const weatherCurrent = transport.calls.filter(
      (url) => url.includes('/cube') && url.includes('sea-mean-deviation'),
    );
    expect(weatherCurrent.every((url) => !url.includes('water-temperature'))).toBe(true);
  });

  it('asks nsbs tiles for 4 m and 9 m rather than 5 m and 10 m', async () => {
    const outDir = await mkdtemp(path.join(tmpdir(), 'sejl-dive-nsbs-'));
    dirs.push(outDir);
    const tile = tilesFromConfig().find((item) => item.id === 'r0c0');
    const transport = scriptedHttp();
    await buildDataset({
      outDir,
      now: NOW,
      tiles: tile ? [tile] : [],
      http: transport.http,
      sleep: async () => undefined,
      pauseMs: 0,
    });
    const diveCubes = transport.calls.filter((url) => url.includes('/cube') && url.includes('water-temperature'));
    expect(diveCubes.length).toBeGreaterThan(0);
    expect(diveCubes.every((url) => url.includes('dkss_nsbs'))).toBe(true);
    expect(diveCubes.every((url) => url.includes('current-4m-u') && url.includes('current-9m-u'))).toBe(true);
    expect(diveCubes.every((url) => !url.includes('current-5m-u') && !url.includes('current-10m-u'))).toBe(
      true,
    );
  });

  it('still publishes weather tiles when every dive cube fails', async () => {
    const outDir = await mkdtemp(path.join(tmpdir(), 'sejl-dive-fail-'));
    dirs.push(outDir);
    const tile = tilesFromConfig().find((item) => item.id === 'r0c2');
    await buildDataset({
      outDir,
      now: NOW,
      tiles: tile ? [tile] : [],
      pauseMs: 0,
      sleep: async () => undefined,
      previous: { getTile: async () => null, getDiveTile: async () => null },
      http: (url) => {
        if (url.includes('/instances') && !url.includes('/cube')) {
          return Promise.resolve(jsonResponse(200, { instances: [{ id: '2026-11-25T150000Z' }] }));
        }
        if (url.includes('water-temperature')) {
          return Promise.resolve(jsonResponse(500, { message: 'dive down' }));
        }
        return Promise.resolve(jsonResponse(200, coverageBody(url)));
      },
    });
    expect(existsSync(path.join(outDir, 'manifest.json'))).toBe(true);
    expect(existsSync(path.join(outDir, 'wind', 'r0c2.json'))).toBe(true);
    expect(existsSync(path.join(outDir, 'current', 'r0c2.json'))).toBe(true);
    expect(existsSync(path.join(outDir, 'dive', 'r0c2.json'))).toBe(false);
    const weather = JSON.parse(await readFile(path.join(outDir, 'manifest.json'), 'utf8')) as {
      tiles: { kind: string }[];
    };
    expect(weather.tiles).toHaveLength(2);
  });

  it('reuses the previous dive tile when the dive fetch fails', async () => {
    const outDir = await mkdtemp(path.join(tmpdir(), 'sejl-dive-reuse-'));
    dirs.push(outDir);
    const previousBody = serializeDiveTile(sailingDiveTile());
    const encoded = new TextEncoder().encode(previousBody);
    const tile = tilesFromConfig().find((item) => item.id === 'r0c2')!;
    await buildDataset({
      outDir,
      now: NOW,
      tiles: [tile],
      pauseMs: 0,
      sleep: async () => undefined,
      http: (url) => {
        if (url.includes('/instances') && !url.includes('/cube')) {
          return Promise.resolve(jsonResponse(200, { instances: [{ id: '2026-11-25T150000Z' }] }));
        }
        if (url.includes('water-temperature')) {
          return Promise.resolve(jsonResponse(500, { message: 'dive down' }));
        }
        return Promise.resolve(jsonResponse(200, coverageBody(url)));
      },
      previous: {
        getTile: async () => null,
        getDiveTile: async (id) =>
          id === tile.id
            ? {
                id,
                bbox: tile.bbox,
                file: `dive/${id}.json`,
                bytes: encoded.byteLength,
                sha256: 'unused',
                model: 'dkss_idw',
                modelRunAt: '2026-11-24T00:00:00.000Z',
                body: encoded,
              }
            : null,
      },
    });
    const reused = await readFile(path.join(outDir, 'dive', 'r0c2.json'), 'utf8');
    expect(reused).toBe(previousBody);
    const diveManifest = JSON.parse(await readFile(path.join(outDir, 'dive', 'manifest.json'), 'utf8')) as {
      tiles: { reused?: boolean; modelRunAt: string }[];
    };
    expect(diveManifest.tiles[0]?.reused).toBe(true);
    expect(diveManifest.tiles[0]?.modelRunAt).toBe('2026-11-24T00:00:00.000Z');
  });
});

function previousDive(tile: { id: string; bbox: { west: number; south: number; east: number; north: number } }, body: string) {
  const encoded = new TextEncoder().encode(body);
  return {
    id: tile.id,
    bbox: tile.bbox,
    file: `dive/${tile.id}.json`,
    bytes: encoded.byteLength,
    sha256: 'unused',
    model: 'dkss_idw',
    modelRunAt: '2026-11-24T00:00:00.000Z',
    body: encoded,
  };
}

function weatherAndDiveHttp(onDive: (url: string) => ReturnType<typeof jsonResponse> | Promise<ReturnType<typeof jsonResponse>>) {
  return (url: string) => {
    if (url.includes('/instances') && !url.includes('/cube')) {
      return Promise.resolve(jsonResponse(200, { instances: [{ id: '2026-11-25T150000Z' }] }));
    }
    if (url.includes('water-temperature')) {
      return Promise.resolve(onDive(url));
    }
    return Promise.resolve(jsonResponse(200, coverageBody(url)));
  };
}

describe('dive phase safeguards', () => {
  it('uses a 10 minute dive budget and opens the circuit after 3 consecutive failures', () => {
    expect(DIVE_PHASE_MAX_MS).toBe(10 * 60 * 1000);
    expect(DIVE_MAX_CONSECUTIVE_FAILURES).toBe(3);
    expect(divePhaseMaxMsFromEnv({})).toBe(DIVE_PHASE_MAX_MS);
    expect(divePhaseMaxMsFromEnv({ DIVE_PHASE_MAX_MS: '120000' })).toBe(120000);
    expect(diveMaxConsecutiveFailuresFromEnv({})).toBe(3);
    expect(diveMaxConsecutiveFailuresFromEnv({ DIVE_MAX_CONSECUTIVE_FAILURES: '2' })).toBe(2);
  });

  it('stops dive fetches when the total time budget is exhausted and reuses previous dive tiles', async () => {
    const outDir = await mkdtemp(path.join(tmpdir(), 'sejl-dive-budget-'));
    dirs.push(outDir);
    const tiles = tilesFromConfig().slice(0, 2);
    const previousBody = serializeDiveTile(sailingDiveTile());
    let clock = 0;
    const diveCalls: string[] = [];
    await buildDataset({
      outDir,
      now: NOW,
      tiles,
      pauseMs: 0,
      sleep: async () => undefined,
      divePhaseMaxMs: 500,
      nowMs: () => clock,
      previous: {
        getTile: async () => null,
        getDiveTile: async (id) => {
          const tile = tiles.find((item) => item.id === id);
          return tile ? previousDive(tile, previousBody) : null;
        },
      },
      http: (url) => {
        if (url.includes('/instances') && !url.includes('/cube')) {
          return Promise.resolve(jsonResponse(200, { instances: [{ id: '2026-11-25T150000Z' }] }));
        }
        if (url.includes('water-temperature')) {
          diveCalls.push(url);
          clock += 1_000;
          return Promise.resolve(jsonResponse(200, coverageBody(url)));
        }
        return Promise.resolve(jsonResponse(200, coverageBody(url)));
      },
    });
    expect(diveCalls).toHaveLength(1);
    expect(await readFile(path.join(outDir, 'dive', `${tiles[0]!.id}.json`), 'utf8')).toBe(previousBody);
    expect(await readFile(path.join(outDir, 'dive', `${tiles[1]!.id}.json`), 'utf8')).toBe(previousBody);
    expect(existsSync(path.join(outDir, 'manifest.json'))).toBe(true);
    expect(existsSync(path.join(outDir, 'wind', `${tiles[0]!.id}.json`))).toBe(true);
    const diveManifest = JSON.parse(await readFile(path.join(outDir, 'dive', 'manifest.json'), 'utf8')) as {
      tiles: { reused?: boolean }[];
    };
    expect(diveManifest.tiles.every((tile) => tile.reused)).toBe(true);
  });

  it('opens the circuit breaker after 3 consecutive dive failures and reuses remaining previous tiles', async () => {
    const outDir = await mkdtemp(path.join(tmpdir(), 'sejl-dive-breaker-'));
    dirs.push(outDir);
    const tiles = tilesFromConfig().slice(0, 4);
    const previousBody = serializeDiveTile(sailingDiveTile());
    const diveCalls: string[] = [];
    await buildDataset({
      outDir,
      now: NOW,
      tiles,
      pauseMs: 0,
      sleep: async () => undefined,
      previous: {
        getTile: async () => null,
        getDiveTile: async (id) => {
          const tile = tiles.find((item) => item.id === id);
          return tile ? previousDive(tile, previousBody) : null;
        },
      },
      http: weatherAndDiveHttp((url) => {
        diveCalls.push(url);
        return jsonResponse(500, { message: 'dive down' });
      }),
    });
    const fourth = tiles[3]!;
    const fourthBox = [
      fourth.bbox.west.toFixed(4),
      fourth.bbox.south.toFixed(4),
      fourth.bbox.east.toFixed(4),
      fourth.bbox.north.toFixed(4),
    ].join(',');
    expect(diveCalls.length).toBeGreaterThan(0);
    expect(diveCalls.every((url) => new URL(url).searchParams.get('bbox') !== fourthBox)).toBe(true);
    expect(await readFile(path.join(outDir, 'dive', `${fourth.id}.json`), 'utf8')).toBe(previousBody);
    expect(existsSync(path.join(outDir, 'manifest.json'))).toBe(true);
    expect(existsSync(path.join(outDir, 'current', `${fourth.id}.json`))).toBe(true);
    const diveManifest = JSON.parse(await readFile(path.join(outDir, 'dive', 'manifest.json'), 'utf8')) as {
      tiles: { id: string; reused?: boolean }[];
    };
    expect(diveManifest.tiles).toHaveLength(4);
    expect(diveManifest.tiles.every((tile) => tile.reused)).toBe(true);
  });

  it('rejects an empty or partial HTTP 200 and does not overwrite the previous dive tile', async () => {
    const outDir = await mkdtemp(path.join(tmpdir(), 'sejl-dive-partial-'));
    dirs.push(outDir);
    const tile = tilesFromConfig().find((item) => item.id === 'r0c2')!;
    const previousBody = serializeDiveTile(sailingDiveTile());
    await buildDataset({
      outDir,
      now: NOW,
      tiles: [tile],
      pauseMs: 0,
      sleep: async () => undefined,
      previous: {
        getTile: async () => null,
        getDiveTile: async (id) => (id === tile.id ? previousDive(tile, previousBody) : null),
      },
      http: weatherAndDiveHttp(() =>
        jsonResponse(200, {
          type: 'Coverage',
          domain: {
            type: 'Domain',
            axes: {
              t: { values: [START] },
              x: { values: [10.75, 10.76] },
              y: { values: [54.45, 54.46] },
            },
          },
          ranges: {
            'current-u': { shape: [1, 2, 2], values: [0.2, 0.2, 0.2, 0.2] },
            'current-v': { shape: [1, 2, 2], values: [0.1, 0.1, 0.1, 0.1] },
            'water-temperature': { shape: [1, 2, 2], values: [8, 8, 8, 8] },
          },
        }),
      ),
    });
    expect(await readFile(path.join(outDir, 'dive', 'r0c2.json'), 'utf8')).toBe(previousBody);
    const diveManifest = JSON.parse(await readFile(path.join(outDir, 'dive', 'manifest.json'), 'utf8')) as {
      tiles: { reused?: boolean }[];
    };
    expect(diveManifest.tiles[0]?.reused).toBe(true);
    expect(existsSync(path.join(outDir, 'manifest.json'))).toBe(true);
    expect(existsSync(path.join(outDir, 'wind', 'r0c2.json'))).toBe(true);
  });
});

describe('AC-28 dive budget', () => {
  it('keeps packed dive tiles far below 10 MB per sailing day', () => {
    const json = serializeDiveTile(sailingDiveTile());
    const raw = Buffer.byteLength(json);
    const gzip = gzipSync(json).byteLength;
    const tiles = 20;
    const rawDk = raw * tiles;
    const gzipDk = gzip * tiles;
    const report = [
      `AC-28 dive rawPerTile=${raw}`,
      `gzipPerTile=${gzip}`,
      `rawDk=${rawDk}`,
      `gzipDk=${gzipDk}`,
      `budget=${AC28_SAILING_DAY_BYTES}`,
    ].join(' ');
    expect(json).toContain('"waterTempC":');
    expect(json).toContain('"bottomDepthM":');
    expect(raw, report).toBeGreaterThan(0);
    expect(gzip, report).toBeLessThan(raw);
    expect(gzipDk, report).toBeLessThan(AC28_SAILING_DAY_BYTES);
    expect(rawDk, report).toBeLessThan(AC28_SAILING_DAY_BYTES);
    console.info(report);
  });
});
