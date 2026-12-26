import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { forced429TileIds, tilesFromConfig, type Tile } from '../src/config';
import { createPublishedPrevious, type PublishedTile } from '../src/previousPages';
import { buildDataset } from '../src/pipeline';
import { coverageBody, jsonResponse } from './support';

const NOW = new Date('2026-11-25T18:20:00.000Z');
const OLD_RUN = '2026-11-24T00:00:00.000Z';
const dirs: string[] = [];

afterEach(async () => {
  delete process.env.FORCE_DMI_429_TILES;
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function previousTile(tile: Tile, kind: 'wind' | 'current', bodyText = 'previous'): PublishedTile {
  const body = new TextEncoder().encode(
    JSON.stringify({ id: tile.id, kind, modelRunAt: OLD_RUN, marker: bodyText }),
  );
  return {
    id: tile.id,
    kind,
    bbox: tile.bbox,
    file: `${kind}/${tile.id}.json`,
    bytes: body.byteLength,
    sha256: createHash('sha256').update(body).digest('hex'),
    model: kind === 'wind' ? 'harmonie_dini_sf' : 'dkss_idw',
    modelRunAt: OLD_RUN,
    body,
  };
}

function httpOk() {
  return (url: string) => {
    if (url.includes('/instances') && !url.includes('/cube')) {
      return Promise.resolve(jsonResponse(200, { instances: [{ id: '2026-11-25T150000Z' }] }));
    }
    return Promise.resolve(jsonResponse(200, coverageBody(url)));
  };
}

describe('tile reuse', () => {
  it('parses FORCE_DMI_429_TILES', () => {
    expect([...forced429TileIds({ FORCE_DMI_429_TILES: ' r0c2, nope, r1c1 ' })]).toEqual([
      'r0c2',
      'r1c1',
    ]);
    expect([...forced429TileIds({})]).toEqual([]);
  });

  it('keeps the published tile modelRunAt when FORCE_DMI_429_TILES forces 429', async () => {
    const outDir = await mkdtemp(path.join(tmpdir(), 'sejl-reuse-'));
    dirs.push(outDir);
    const tiles = tilesFromConfig().filter((tile) => tile.id === 'r0c0' || tile.id === 'r0c2');
    const saved = tiles
      .filter((tile) => tile.id === 'r0c2')
      .flatMap((tile) => [previousTile(tile, 'wind'), previousTile(tile, 'current')]);
    const lines: string[] = [];
    process.env.FORCE_DMI_429_TILES = 'r0c2';
    const report = await buildDataset({
      outDir,
      now: NOW,
      tiles,
      pauseMs: 0,
      sleep: async () => undefined,
      log: (line) => {
        lines.push(line);
      },
      http: httpOk(),
      previous: {
        getTile: (id, kind) => Promise.resolve(saved.find((tile) => tile.id === id && tile.kind === kind) ?? null),
      },
    });

    const retryLines = lines.filter((line) => line.includes('status=429') && line.includes('retryInMs='));
    expect(retryLines.length).toBeGreaterThanOrEqual(3);
    expect(lines.some((line) => line.includes('FORCE_DMI_429'))).toBe(true);
    expect(lines.some((line) => line.includes(`reused modelRunAt=${OLD_RUN}`))).toBe(true);
    expect(report.reused.map((tile) => `${tile.kind}/${tile.id}`).sort()).toEqual([
      'current/r0c2',
      'wind/r0c2',
    ]);
    expect(report.omitted).toEqual([]);

    const manifest = JSON.parse(await readFile(path.join(outDir, 'manifest.json'), 'utf8')) as {
      generatedAt: string;
      omitted: unknown[];
      tiles: {
        id: string;
        kind: string;
        modelRunAt: string;
        ageMs: number;
        reused?: boolean;
        file: string;
        sha256: string;
      }[];
    };
    const generatedMs = Date.parse(manifest.generatedAt);
    for (const kind of ['wind', 'current'] as const) {
      const entry = manifest.tiles.find((tile) => tile.id === 'r0c2' && tile.kind === kind);
      const fresh = manifest.tiles.find((tile) => tile.id === 'r0c0' && tile.kind === kind);
      expect(entry?.modelRunAt).toBe(OLD_RUN);
      expect(entry?.reused).toBe(true);
      expect(entry?.ageMs).toBe(generatedMs - Date.parse(OLD_RUN));
      expect(fresh?.modelRunAt).not.toBe(OLD_RUN);
      expect(fresh?.reused).toBeUndefined();
      const file = await readFile(path.join(outDir, entry!.file));
      expect(createHash('sha256').update(file).digest('hex')).toBe(entry?.sha256);
      expect(Buffer.from(file).equals(Buffer.from(saved.find((tile) => tile.kind === kind)!.body))).toBe(true);
    }
  });

  it('reuses the published tile when Retry-After is longer than 120 seconds', async () => {
    const outDir = await mkdtemp(path.join(tmpdir(), 'sejl-long-retry-'));
    dirs.push(outDir);
    const tile = tilesFromConfig().find((item) => item.id === 'r0c2');
    expect(tile).toBeTruthy();
    const saved = [previousTile(tile!, 'wind'), previousTile(tile!, 'current')];
    let cubes = 0;
    const report = await buildDataset({
      outDir,
      now: NOW,
      tiles: [tile!],
      pauseMs: 0,
      sleep: async () => undefined,
      http: (url) => {
        if (url.includes('/cube') && !url.includes('water-temperature')) {
          cubes += 1;
          return Promise.resolve({
            status: 429,
            body: new TextEncoder().encode('{"message":"slow"}'),
            headers: { get: (name) => (name.toLowerCase() === 'retry-after' ? '600' : null) },
          });
        }
        return Promise.resolve(jsonResponse(200, { instances: [{ id: '2026-11-25T150000Z' }] }));
      },
      previous: {
        getTile: (id, kind) => Promise.resolve(saved.find((item) => item.id === id && item.kind === kind) ?? null),
      },
    });
    expect(cubes).toBe(2);
    expect(report.reused.map((item) => item.modelRunAt)).toEqual([OLD_RUN, OLD_RUN]);
    expect(report.omitted).toEqual([]);
  });

  it('omits a failed tile when Pages has no previous file and still publishes the rest', async () => {
    const outDir = await mkdtemp(path.join(tmpdir(), 'sejl-omit-'));
    dirs.push(outDir);
    const tiles = tilesFromConfig().filter((tile) => tile.id === 'r0c0' || tile.id === 'r0c2');
    const report = await buildDataset({
      outDir,
      now: NOW,
      tiles,
      pauseMs: 0,
      sleep: async () => undefined,
      force429Tiles: new Set(['r0c2']),
      http: httpOk(),
      previous: { getTile: async () => null },
    });
    expect(report.reused).toEqual([]);
    expect(report.omitted.map((tile) => `${tile.kind}/${tile.id}`).sort()).toEqual([
      'current/r0c2',
      'wind/r0c2',
    ]);
    const manifest = JSON.parse(await readFile(path.join(outDir, 'manifest.json'), 'utf8')) as {
      tiles: { id: string }[];
      omitted: { id: string; kind: string; reason: string }[];
    };
    expect(manifest.tiles.some((tile) => tile.id === 'r0c2')).toBe(false);
    expect(manifest.tiles.some((tile) => tile.id === 'r0c0')).toBe(true);
    expect(manifest.omitted).toHaveLength(2);
    expect(manifest.omitted.every((tile) => tile.reason.includes('429'))).toBe(true);
    expect(existsSync(path.join(outDir, 'wind', 'r0c2.json'))).toBe(false);
  });

  it('fails the build only when every tile fails and nothing can be reused', async () => {
    const outDir = await mkdtemp(path.join(tmpdir(), 'sejl-all-fail-'));
    dirs.push(outDir);
    const tile = tilesFromConfig().find((item) => item.id === 'r0c2');
    await expect(
      buildDataset({
        outDir,
        now: NOW,
        tiles: tile ? [tile] : [],
        pauseMs: 0,
        sleep: async () => undefined,
        force429Tiles: new Set(['r0c2']),
        http: httpOk(),
        previous: { getTile: async () => null },
      }),
    ).rejects.toThrow(/all tiles failed/);
    expect(existsSync(path.join(outDir, 'manifest.json'))).toBe(false);
  });
});

describe('published Pages tile', () => {
  it('returns the published bytes and its own modelRunAt, and rejects a bad hash', async () => {
    const tile = tilesFromConfig().find((item) => item.id === 'r0c2');
    expect(tile).toBeTruthy();
    const published = previousTile(tile!, 'current');
    let manifestCalls = 0;
    const manifest = {
      tiles: [
        {
          id: published.id,
          kind: published.kind,
          bbox: published.bbox,
          file: published.file,
          sha256: published.sha256,
          model: published.model,
          modelRunAt: published.modelRunAt,
        },
      ],
    };
    const previous = createPublishedPrevious({
      cacheKey: 'test',
      manifestUrl: 'https://example.test/manifest.json',
      log: () => undefined,
      fetchImpl: (url) => {
        const href = String(url);
        if (href.includes('manifest')) {
          manifestCalls += 1;
          return Promise.resolve(new Response(JSON.stringify(manifest), { status: 200 }));
        }
        return Promise.resolve(new Response(new TextDecoder().decode(published.body), { status: 200 }));
      },
    });
    const got = await previous.getTile('r0c2', 'current');
    expect(got?.modelRunAt).toBe(OLD_RUN);
    expect(got?.sha256).toBe(published.sha256);
    expect(Buffer.from(got?.body ?? []).equals(Buffer.from(published.body))).toBe(true);
    await previous.getTile('r0c2', 'wind');
    expect(manifestCalls).toBe(1);

    const mismatch = createPublishedPrevious({
      cacheKey: 'bad',
      manifestUrl: 'https://example.test/manifest.json',
      log: () => undefined,
      fetchImpl: (url) => {
        const href = String(url);
        if (href.includes('manifest')) {
          return Promise.resolve(new Response(JSON.stringify(manifest), { status: 200 }));
        }
        return Promise.resolve(new Response('not-the-file', { status: 200 }));
      },
    });
    expect(await mismatch.getTile('r0c2', 'current')).toBeNull();
  });
});
