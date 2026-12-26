import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DATA_ATTRIBUTION, tilesFromConfig } from '../src/config';
import { serializeDiveTile } from '../src/dive/serialize';
import { coverageBody, jsonResponse } from './support';

const diveFs = vi.hoisted(() => ({
  failIncludes: null as string | null,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      const file = String(args[0]);
      if (diveFs.failIncludes && file.includes(diveFs.failIncludes)) {
        throw new Error(`forced dive write failure: ${diveFs.failIncludes}`);
      }
      return actual.writeFile(...args);
    },
  };
});

const { buildDataset } = await import('../src/pipeline');

const NOW = new Date('2026-11-25T18:20:00.000Z');
const dirs: string[] = [];

afterEach(async () => {
  diveFs.failIncludes = null;
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function previousBody(): string {
  const times = Array.from({ length: 17 }, (_, step) =>
    new Date(Date.parse('2026-11-25T18:00:00Z') + step * 3 * 60 * 60 * 1000).toISOString().replace('.000Z', 'Z'),
  );
  return serializeDiveTile({
    regionId: 'dk',
    providerId: 'dmi-edr',
    model: 'dkss_idw',
    modelRunAt: '2026-11-24T00:00:00.000Z',
    fetchedAt: '2026-11-25T18:00:00.000Z',
    expiresAt: '2026-11-27T21:00:00Z',
    license: 'CC BY 4.0',
    licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
    attribution: DATA_ATTRIBUTION,
    timeAxis: times,
    depthLevels: ['surface', '5m', '10m', 'bottom'],
    geometry: {
      kind: 'grid',
      latitudes: Array.from({ length: 10 }, (_, index) => 55.4 + index * 0.09),
      longitudes: Array.from({ length: 10 }, (_, index) => 10.1 + index * 0.16),
      samples: times.map(() =>
        Array.from({ length: 10 }, () =>
          Array.from({ length: 10 }, () => ({
            surface: { current: { directionDegrees: 90, speed: 0.2, unit: 'm/s' as const }, waterTempC: 8 },
          })),
        ),
      ),
    },
  });
}

async function publishWithDiveWriteFailure(failIncludes: string): Promise<string> {
  const outDir = await mkdtemp(path.join(tmpdir(), 'sejl-dive-write-'));
  dirs.push(outDir);
  const tile = tilesFromConfig().find((item) => item.id === 'r0c2')!;
  const body = previousBody();
  const encoded = new TextEncoder().encode(body);
  diveFs.failIncludes = failIncludes;
  await buildDataset({
    outDir,
    now: NOW,
    tiles: [tile],
    pauseMs: 0,
    sleep: async () => undefined,
    previous: {
      getTile: async () => null,
      getDiveTile: async () => ({
        id: tile.id,
        bbox: tile.bbox,
        file: `dive/${tile.id}.json`,
        bytes: encoded.byteLength,
        sha256: 'unused',
        model: 'dkss_idw',
        modelRunAt: '2026-11-24T00:00:00.000Z',
        body: encoded,
      }),
    },
    http: (url) => {
      if (url.includes('/instances') && !url.includes('/cube')) {
        return Promise.resolve(jsonResponse(200, { instances: [{ id: '2026-11-25T150000Z' }] }));
      }
      return Promise.resolve(jsonResponse(200, coverageBody(url)));
    },
  });
  return outDir;
}

describe('dive phase write isolation', () => {
  it('still publishes weather tiles and manifest.json when writing a dive tile fails', async () => {
    const outDir = await publishWithDiveWriteFailure(`${path.sep}dive${path.sep}r0c2.json`);
    expect(existsSync(path.join(outDir, 'manifest.json'))).toBe(true);
    expect(existsSync(path.join(outDir, 'wind', 'r0c2.json'))).toBe(true);
    expect(existsSync(path.join(outDir, 'current', 'r0c2.json'))).toBe(true);
    const weather = JSON.parse(await readFile(path.join(outDir, 'manifest.json'), 'utf8')) as {
      tiles: { kind: string; file: string }[];
    };
    expect(weather.tiles).toHaveLength(2);
    expect(weather.tiles.every((tile) => tile.kind === 'wind' || tile.kind === 'current')).toBe(true);
  });

  it('still publishes weather tiles and manifest.json when writing dive/manifest.json fails', async () => {
    const outDir = await publishWithDiveWriteFailure(`${path.sep}dive${path.sep}manifest.json`);
    expect(existsSync(path.join(outDir, 'manifest.json'))).toBe(true);
    expect(existsSync(path.join(outDir, 'wind', 'r0c2.json'))).toBe(true);
    expect(existsSync(path.join(outDir, 'current', 'r0c2.json'))).toBe(true);
    const weather = JSON.parse(await readFile(path.join(outDir, 'manifest.json'), 'utf8')) as {
      tiles: { kind: string }[];
    };
    expect(weather.tiles).toHaveLength(2);
    expect(weather.tiles.every((tile) => tile.kind === 'wind' || tile.kind === 'current')).toBe(true);
  });
});
