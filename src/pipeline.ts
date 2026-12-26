/**
 * Fetch every configured tile from DMI, convert it with the app's forecast
 * logic, and publish one JSON file per tile and kind plus manifest.json.
 * One failed tile is replaced by the last published Pages file, keeping that
 * file's modelRunAt. The build fails only when every tile fails.
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  coverageUrl,
  crs84Bbox,
  DMI_EDR_BASE,
  forecastWindow,
  formatUtc,
  pickModelRun,
} from './app/client';
import { mergeCoverageGrids, parseCoverage, type CoverageGrid } from './app/coverage';
import { forecastFromCoverage } from './app/convert';
import { nativeBboxKm } from './app/lambert';
import type { NeutralForecast } from './app/types';
import { FORECAST_STEP_MS } from './app/vectorGrid';
import {
  currentCollection,
  DATA_ATTRIBUTION,
  DATA_LICENSE,
  DATA_LICENSE_URL,
  DKSS_IDW_COLLECTION,
  DKSS_NSBS_COLLECTION,
  diveMaxConsecutiveFailuresFromEnv,
  divePhaseMaxMsFromEnv,
  FORMAT_VERSION,
  forced429TileIds,
  HARMONIE_COLLECTION,
  pauseMsFromEnv,
  tilesFromConfig,
  type Tile,
} from './config';
import {
  createSerialClient,
  defaultHttp,
  delay,
  isRetryableStatus,
  type DmiHttp,
  type FetchStats,
} from './dmi/serial';
import { diveForecastFromCoverage, type DiveForecast } from './dive/convert';
import {
  DIVE_FORMAT_VERSION,
  assertDiveCoverage,
  diveCubeParameterName,
  mappingDocument,
  splitForecastWindow,
} from './dive/mapping';
import { serializeDiveTile } from './dive/serialize';
import {
  createPublishedPrevious,
  type PreviousPages,
  type PublishedDiveTile,
  type PublishedTile,
} from './previousPages';
import { serializeTile } from './serializeTile';

export type ManifestTile = {
  id: string;
  kind: 'wind' | 'current';
  bbox: Tile['bbox'];
  file: string;
  bytes: number;
  sha256: string;
  model: string;
  modelRunAt: string;
  /** Age of modelRunAt at generatedAt, in milliseconds. */
  ageMs: number;
  /** Present when the bytes are the previous Pages file, not a new DMI fetch. */
  reused?: boolean;
};

export type OmittedTile = {
  id: string;
  kind: 'wind' | 'current';
  reason: string;
};

export type Manifest = {
  generatedAt: string;
  formatVersion: string;
  attribution: string;
  license: string;
  licenseUrl: string;
  modelRuns: { kind: 'wind' | 'current'; model: string; modelRunAt: string }[];
  tiles: ManifestTile[];
  omitted: OmittedTile[];
};

export type DiveManifestTile = {
  id: string;
  kind: 'dive';
  bbox: Tile['bbox'];
  file: string;
  bytes: number;
  sha256: string;
  model: string;
  modelRunAt: string;
  ageMs: number;
  reused?: boolean;
};

export type DiveOmittedTile = {
  id: string;
  kind: 'dive';
  reason: string;
};

export type DiveManifest = {
  generatedAt: string;
  formatVersion: string;
  attribution: string;
  license: string;
  licenseUrl: string;
  depthLevels: readonly ['surface', '5m', '10m', 'bottom'];
  mapping: ReturnType<typeof mappingDocument>;
  modelRuns: { kind: 'dive'; model: string; modelRunAt: string }[];
  tiles: DiveManifestTile[];
  omitted: DiveOmittedTile[];
};

export type BuildReport = {
  calls: number;
  saw429: boolean;
  durationMs: number;
  bytes: number;
  outDir: string;
  reused: Pick<ManifestTile, 'id' | 'kind' | 'model' | 'modelRunAt' | 'ageMs'>[];
  omitted: OmittedTile[];
};

export type BuildOptions = {
  outDir: string;
  now?: Date;
  tiles?: readonly Tile[];
  http?: DmiHttp;
  sleep?: (ms: number) => Promise<void>;
  pauseMs?: number;
  previous?: PreviousPages;
  /** Overrides FORCE_DMI_429_TILES when set, including an empty set. */
  force429Tiles?: ReadonlySet<string>;
  log?: (line: string) => void;
  /** Overrides DIVE_PHASE_MAX_MS. Tests use a short budget. */
  divePhaseMaxMs?: number;
  /** Overrides DIVE_MAX_CONSECUTIVE_FAILURES. */
  diveMaxConsecutiveFailures?: number;
  /** Clock for the dive-phase budget. Defaults to Date.now. */
  nowMs?: () => number;
};

function defaultBuildLog(line: string): void {
  if (process.env.VITEST === 'true') {
    return;
  }
  console.error(line);
}

function clip(text: string): string {
  return text.length > 500 ? `${text.slice(0, 500)}…` : text;
}

type ModelRun = { id: string; modelRunAt: string };

class DmiStatusError extends Error {
  readonly status: number;

  constructor(status: number, url: string) {
    super(`DMI HTTP ${status} for ${url}`);
    this.name = 'DmiStatusError';
    this.status = status;
  }
}

function expectedSteps(start: Date): string[] {
  const steps: string[] = [];
  for (let hour = 0; hour <= 48; hour += 3) {
    steps.push(formatUtc(new Date(start.getTime() + hour * 60 * 60 * 1000)));
  }
  return steps;
}

function assertSteps(timeAxis: readonly string[], start: Date): void {
  const got = new Set(timeAxis.map((iso) => formatUtc(new Date(Date.parse(iso)))));
  const missing = expectedSteps(start).filter((step) => !got.has(step));
  if (missing.length > 0) {
    throw new Error(`Forecast is missing steps ${missing.join(', ')}`);
  }
}

function publish(forecast: NeutralForecast, start: Date): NeutralForecast {
  assertSteps(forecast.timeAxis, start);
  return {
    ...forecast,
    license: DATA_LICENSE,
    licenseUrl: DATA_LICENSE_URL,
    attribution: DATA_ATTRIBUTION,
  };
}

function axisCenters(min: number, max: number): number[] {
  const span = Math.max(max - min, 1e-9);
  const step = span / 10;
  return Array.from({ length: 10 }, (_, index) => min + (index + 0.5) * step);
}

function gridHasSteps(grid: CoverageGrid, start: Date): boolean {
  const got = new Set(grid.times.map((iso) => formatUtc(new Date(Date.parse(iso)))));
  return expectedSteps(start).every((step) => got.has(step));
}

/** A sea model can return a cube whose every sample is on land. The file still has the 17 steps. */
function withAllSteps(
  forecast: NeutralForecast | null,
  start: Date,
  tile: Tile,
  run: ModelRun,
  model: string,
  fetchedAt: string,
): NeutralForecast {
  const steps = expectedSteps(start);
  const emptyRows = (latitudes: readonly number[], longitudes: readonly number[]) =>
    latitudes.map(() => longitudes.map(() => ({})));
  if (!forecast || forecast.geometry.kind !== 'grid') {
    const latitudes = axisCenters(tile.bbox.south, tile.bbox.north);
    const longitudes = axisCenters(tile.bbox.west, tile.bbox.east);
    return publish(
      {
        regionId: 'dk',
        providerId: 'dmi-edr',
        model,
        modelRunAt: run.modelRunAt,
        fetchedAt,
        expiresAt: formatUtc(new Date(Date.parse(steps[steps.length - 1] ?? '') + FORECAST_STEP_MS)),
        license: DATA_LICENSE,
        licenseUrl: DATA_LICENSE_URL,
        attribution: DATA_ATTRIBUTION,
        timeAxis: steps,
        geometry: {
          kind: 'grid',
          latitudes,
          longitudes,
          samples: steps.map(() => emptyRows(latitudes, longitudes)),
        },
      },
      start,
    );
  }
  const { latitudes, longitudes, samples: source } = forecast.geometry;
  const byTime = new Map(
    forecast.timeAxis.map((time, index) => [formatUtc(new Date(Date.parse(time))), index]),
  );
  const samples = steps.map((step) => {
    const index = byTime.get(step);
    return index === undefined ? emptyRows(latitudes, longitudes) : source[index] ?? emptyRows(latitudes, longitudes);
  });
  return publish(
    {
      ...forecast,
      timeAxis: steps,
      geometry: { kind: 'grid', latitudes, longitudes, samples },
    },
    start,
  );
}

export async function buildDataset(options: BuildOptions): Promise<BuildReport> {
  const started = Date.now();
  const now = options.now ?? new Date();
  const tiles = options.tiles ?? tilesFromConfig();
  const window = forecastWindow(now);
  const stats: FetchStats = { calls: 0, saw429: false };
  const log = options.log ?? defaultBuildLog;
  const forced = options.force429Tiles ?? forced429TileIds();
  let forceCube = false;
  const innerHttp = options.http ?? defaultHttp;
  const http: DmiHttp = async (url) => {
    if (forceCube && url.includes('/cube')) {
      log(`FORCE_DMI_429 status=429 url=${url}`);
      return {
        status: 429,
        body: new TextEncoder().encode('{"message":"forced 429"}'),
        headers: { get: () => null },
      };
    }
    return innerHttp(url);
  };
  const get = createSerialClient({
    http,
    sleep: options.sleep ?? delay,
    stats,
    pauseMs: options.pauseMs ?? pauseMsFromEnv(),
    log,
  });
  const previous = options.previous ?? createPublishedPrevious({ log, cacheKey: String(started) });
  const runs = new Map<string, ModelRun>();
  const resolved = path.resolve(options.outDir);
  const staging = `${resolved}.partial`;
  const backup = `${resolved}.bak`;

  await rm(staging, { recursive: true, force: true });
  await mkdir(staging, { recursive: true });

  try {
    const written: DraftTile[] = [];
    const omitted: OmittedTile[] = [];
    for (const tile of tiles) {
      for (const kind of ['wind', 'current'] as const) {
        forceCube = forced.has(tile.id);
        try {
          const forecast = kind === 'wind' ? await loadWind(tile) : await loadCurrent(tile);
          written.push(await writeTile(staging, tile, kind, forecast));
          log(`tile ${tile.id} ${kind}=${forecast.model}`);
        } catch (error) {
          const reason = clip(error instanceof Error ? error.message : String(error));
          log(`tile ${tile.id} ${kind} failed: ${reason}`);
          let saved: PublishedTile | null = null;
          try {
            saved = await previous.getTile(tile.id, kind);
          } catch (previousError) {
            const message = previousError instanceof Error ? previousError.message : String(previousError);
            log(`tile ${tile.id} ${kind} previous unavailable: ${message}`);
          }
          if (saved) {
            written.push(await writeReused(staging, saved));
            log(`tile ${tile.id} ${kind} reused modelRunAt=${saved.modelRunAt}`);
          } else {
            omitted.push({ id: tile.id, kind, reason });
            log(`tile ${tile.id} ${kind} omitted: no previous tile`);
          }
        } finally {
          forceCube = false;
        }
      }
    }
    if (written.length === 0) {
      const list = omitted.map((item) => `${item.kind}/${item.id}`).join(', ');
      throw new Error(`all tiles failed (${omitted.length}): ${list}`);
    }
    const manifest = manifestFor(written, omitted);
    const manifestJson = JSON.stringify(manifest);
    const indexHtml = pagesIndexHtml();
    await writeFile(path.join(staging, 'manifest.json'), manifestJson);
    await writeFile(path.join(staging, 'index.html'), indexHtml);
    await writeFile(path.join(staging, '.nojekyll'), '');
    const diveWritten: DiveDraftTile[] = [];
    let diveManifestJson = '';
    try {
      diveManifestJson = await runDivePhase({
        tiles,
        staging,
        previous,
        log,
        forced,
        setForceCube: (value) => {
          forceCube = value;
        },
        loadDive: (tile, assertCanFetch) => loadDive(tile, assertCanFetch),
        nowMs: options.nowMs ?? Date.now,
        divePhaseMaxMs: options.divePhaseMaxMs ?? divePhaseMaxMsFromEnv(),
        diveMaxConsecutiveFailures:
          options.diveMaxConsecutiveFailures ?? diveMaxConsecutiveFailuresFromEnv(),
        diveWritten,
      });
    } catch (error) {
      const reason = clip(error instanceof Error ? error.message : String(error));
      log(`dive phase failed: ${reason}`);
    } finally {
      forceCube = false;
    }
    await publishStaging(staging, resolved, backup);
    const bytes =
      manifest.tiles.reduce((sum, tile) => sum + tile.bytes, 0) +
      diveWritten.reduce((sum, tile) => sum + tile.bytes, 0) +
      Buffer.byteLength(manifestJson) +
      Buffer.byteLength(diveManifestJson) +
      Buffer.byteLength(indexHtml);
    return {
      calls: stats.calls,
      saw429: stats.saw429,
      durationMs: Date.now() - started,
      bytes,
      outDir: resolved,
      reused: manifest.tiles
        .filter((tile) => tile.reused)
        .map((tile) => ({
          id: tile.id,
          kind: tile.kind,
          model: tile.model,
          modelRunAt: tile.modelRunAt,
          ageMs: tile.ageMs,
        })),
      omitted: manifest.omitted,
    };
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }

  async function modelRun(collection: string): Promise<ModelRun> {
    const cached = runs.get(collection);
    if (cached) {
      return cached;
    }
    const url = `${DMI_EDR_BASE}/${collection}/instances`;
    const response = await get(url);
    if (response.status !== 200) {
      throw new DmiStatusError(response.status, url);
    }
    const picked = pickModelRun(response.json, now);
    if (!picked) {
      throw new Error(`${collection} has no model run from the last 24 hours.`);
    }
    runs.set(collection, picked);
    return picked;
  }

  async function loadCube(input: {
    collection: string;
    instance: string;
    bbox: string;
    parameters: string;
    crs: 'native' | 'crs84';
    start: Date;
    end: Date;
  }): Promise<CoverageGrid> {
    const url = coverageUrl(input);
    const response = await get(url);
    const span = input.end.getTime() - input.start.getTime();
    if (response.status === 413 && span > FORECAST_STEP_MS) {
      const mid = new Date(input.start.getTime() + Math.floor(span / 2));
      mid.setUTCMinutes(0, 0, 0);
      if (mid.getTime() <= input.start.getTime() || mid.getTime() >= input.end.getTime()) {
        throw new Error(`DMI returned 413 and the interval cannot be split: ${url}`);
      }
      const left = await loadCube({ ...input, start: input.start, end: mid });
      const right = await loadCube({ ...input, start: mid, end: input.end });
      const merged = mergeCoverageGrids([left, right]);
      if (!merged) {
        throw new Error(`DMI 413 split could not be merged: ${url}`);
      }
      return merged;
    }
    if (response.status !== 200) {
      throw new DmiStatusError(response.status, url);
    }
    const grid = parseCoverage(response.json);
    if (!grid) {
      throw new Error(`DMI coverage could not be parsed: ${url}`);
    }
    return grid;
  }

  function toForecast(
    grid: CoverageGrid,
    kind: 'wind' | 'current',
    tile: Tile,
    run: ModelRun,
    model: string,
  ): NeutralForecast {
    if (!gridHasSteps(grid, window.start)) {
      throw new Error(`${kind} ${tile.id} (${model}) is missing forecast steps`);
    }
    const fetchedAt = now.toISOString();
    const forecast = forecastFromCoverage({
      grid,
      kind,
      regionId: 'dk',
      model,
      modelRunAt: run.modelRunAt,
      fetchedAt,
      nowMs: now.getTime(),
      earliestMs: window.start.getTime(),
      latestMs: window.end.getTime(),
      bounds: tile.bbox,
    });
    return withAllSteps(forecast, window.start, tile, run, model, fetchedAt);
  }

  async function loadWind(tile: Tile): Promise<NeutralForecast> {
    const run = await modelRun(HARMONIE_COLLECTION);
    const parameterSets = [
      'wind-10m-u,wind-10m-v,total-precipitation,gust-wind-speed-10m',
      'wind-10m-u,wind-10m-v,total-precipitation',
      'wind-10m-u,wind-10m-v',
      'wind-speed-10m,wind-dir-10m',
    ];
    let last: Error | null = null;
    for (const parameters of parameterSets) {
      try {
        const grid = await loadCube({
          collection: HARMONIE_COLLECTION,
          instance: run.id,
          bbox: nativeBboxKm(tile.bbox),
          parameters,
          crs: 'native',
          start: window.start,
          end: window.end,
        });
        return toForecast(grid, 'wind', tile, run, HARMONIE_COLLECTION);
      } catch (error) {
        if (error instanceof DmiStatusError && isRetryableStatus(error.status)) {
          throw new Error(`Wind tile ${tile.id} failed: ${error.message}`);
        }
        last = error instanceof Error ? error : new Error(String(error));
      }
    }
    throw new Error(`Wind tile ${tile.id} failed: ${last?.message ?? 'unknown error'}`);
  }

  async function loadCurrent(tile: Tile): Promise<NeutralForecast> {
    const preferred = currentCollection(tile);
    const collections =
      preferred === DKSS_IDW_COLLECTION
        ? [DKSS_IDW_COLLECTION, DKSS_NSBS_COLLECTION]
        : [DKSS_NSBS_COLLECTION];
    const parameterSets = ['current-u,current-v,sea-mean-deviation', 'current-u,current-v'];
    let last: Error | null = null;
    for (const collection of collections) {
      for (const parameters of parameterSets) {
        try {
          const run = await modelRun(collection);
          const grid = await loadCube({
            collection,
            instance: run.id,
            bbox: crs84Bbox(tile.bbox),
            parameters,
            crs: 'crs84',
            start: window.start,
            end: window.end,
          });
          return toForecast(grid, 'current', tile, run, collection);
        } catch (error) {
          if (error instanceof DmiStatusError && isRetryableStatus(error.status)) {
            throw new Error(`Current tile ${tile.id} failed: ${error.message}`);
          }
          last = error instanceof Error ? error : new Error(String(error));
        }
      }
    }
    throw new Error(`Current tile ${tile.id} failed: ${last?.message ?? 'unknown error'}`);
  }

  async function loadDive(tile: Tile, assertCanFetch: () => void): Promise<DiveForecast> {
    const preferred = currentCollection(tile);
    const collections =
      preferred === DKSS_IDW_COLLECTION
        ? [DKSS_IDW_COLLECTION, DKSS_NSBS_COLLECTION]
        : [DKSS_NSBS_COLLECTION];
    let last: Error | null = null;
    for (const collection of collections) {
      try {
        assertCanFetch();
        const run = await modelRun(collection);
        const parameters = diveCubeParameterName(collection);
        const parts: CoverageGrid[] = [];
        for (const chunk of splitForecastWindow(window.start, window.end)) {
          assertCanFetch();
          const part = await loadCube({
            collection,
            instance: run.id,
            bbox: crs84Bbox(tile.bbox),
            parameters,
            crs: 'crs84',
            start: chunk.start,
            end: chunk.end,
          });
          assertDiveCoverage(part, collection);
          parts.push(part);
        }
        const grid = mergeCoverageGrids(parts);
        if (!grid) {
          throw new Error(`Dive tile ${tile.id} (${collection}) could not merge cubes`);
        }
        assertDiveCoverage(grid, collection);
        if (!gridHasSteps(grid, window.start)) {
          throw new Error(`dive ${tile.id} (${collection}) is missing forecast steps`);
        }
        return diveForecastFromCoverage({
          grid,
          collection,
          regionId: 'dk',
          model: collection,
          modelRunAt: run.modelRunAt,
          fetchedAt: now.toISOString(),
          earliestMs: window.start.getTime(),
          latestMs: window.end.getTime(),
          bounds: tile.bbox,
          steps: expectedSteps(window.start),
          license: DATA_LICENSE,
          licenseUrl: DATA_LICENSE_URL,
          attribution: DATA_ATTRIBUTION,
        });
      } catch (error) {
        if (error instanceof DivePhaseStopError) {
          throw error;
        }
        if (error instanceof DmiStatusError && isRetryableStatus(error.status)) {
          throw new Error(`Dive tile ${tile.id} failed: ${error.message}`);
        }
        last = error instanceof Error ? error : new Error(String(error));
      }
    }
    throw new Error(`Dive tile ${tile.id} failed: ${last?.message ?? 'unknown error'}`);
  }
}

class DivePhaseStopError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DivePhaseStopError';
  }
}

type DraftTile = Omit<ManifestTile, 'ageMs'>;
type DiveDraftTile = Omit<DiveManifestTile, 'ageMs'>;

async function reuseOrOmitDive(input: {
  staging: string;
  tile: Tile;
  reason: string;
  previous: PreviousPages;
  log: (line: string) => void;
  diveWritten: DiveDraftTile[];
  diveOmitted: DiveOmittedTile[];
}): Promise<void> {
  let saved: PublishedDiveTile | null = null;
  try {
    saved = input.previous.getDiveTile ? await input.previous.getDiveTile(input.tile.id) : null;
  } catch (previousError) {
    const message = previousError instanceof Error ? previousError.message : String(previousError);
    input.log(`tile ${input.tile.id} dive previous unavailable: ${message}`);
  }
  if (saved) {
    try {
      input.diveWritten.push(await writeReusedDive(input.staging, saved));
      input.log(`tile ${input.tile.id} dive reused modelRunAt=${saved.modelRunAt}`);
      return;
    } catch (writeError) {
      const message = writeError instanceof Error ? writeError.message : String(writeError);
      input.log(`tile ${input.tile.id} dive reuse write failed: ${message}`);
    }
  }
  input.diveOmitted.push({ id: input.tile.id, kind: 'dive', reason: input.reason });
  input.log(`tile ${input.tile.id} dive omitted: no previous tile`);
}

async function runDivePhase(input: {
  tiles: readonly Tile[];
  staging: string;
  previous: PreviousPages;
  log: (line: string) => void;
  forced: ReadonlySet<string>;
  setForceCube: (value: boolean) => void;
  loadDive: (tile: Tile, assertCanFetch: () => void) => Promise<DiveForecast>;
  nowMs: () => number;
  divePhaseMaxMs: number;
  diveMaxConsecutiveFailures: number;
  diveWritten: DiveDraftTile[];
}): Promise<string> {
  const diveOmitted: DiveOmittedTile[] = [];
  const diveStarted = input.nowMs();
  let consecutiveFailures = 0;
  let stopFetching: string | null = null;

  const budgetExhausted = (): boolean => input.nowMs() - diveStarted >= input.divePhaseMaxMs;

  const assertCanFetch = (): void => {
    if (budgetExhausted()) {
      throw new DivePhaseStopError('dive phase time budget exhausted');
    }
  };

  for (const tile of input.tiles) {
    if (!stopFetching && budgetExhausted()) {
      stopFetching = 'dive phase time budget exhausted';
      input.log(`dive phase stopped: ${stopFetching}`);
    }
    if (!stopFetching && consecutiveFailures >= input.diveMaxConsecutiveFailures) {
      stopFetching = `dive circuit breaker open after ${input.diveMaxConsecutiveFailures} consecutive failures`;
      input.log(`dive phase stopped: ${stopFetching}`);
    }
    if (stopFetching) {
      await reuseOrOmitDive({
        staging: input.staging,
        tile,
        reason: stopFetching,
        previous: input.previous,
        log: input.log,
        diveWritten: input.diveWritten,
        diveOmitted,
      });
      continue;
    }
    input.setForceCube(input.forced.has(tile.id));
    try {
      const forecast = await input.loadDive(tile, assertCanFetch);
      input.diveWritten.push(await writeDiveTile(input.staging, tile, forecast));
      consecutiveFailures = 0;
      input.log(`tile ${tile.id} dive=${forecast.model}`);
    } catch (error) {
      const reason = clip(error instanceof Error ? error.message : String(error));
      input.log(`tile ${tile.id} dive failed: ${reason}`);
      consecutiveFailures += 1;
      if (error instanceof DivePhaseStopError) {
        stopFetching = error.message;
      }
      await reuseOrOmitDive({
        staging: input.staging,
        tile,
        reason,
        previous: input.previous,
        log: input.log,
        diveWritten: input.diveWritten,
        diveOmitted,
      });
    } finally {
      input.setForceCube(false);
    }
  }

  if (input.diveWritten.length === 0) {
    return '';
  }
  const diveManifest = diveManifestFor(input.diveWritten, diveOmitted);
  const diveManifestJson = JSON.stringify(diveManifest);
  await mkdir(path.join(input.staging, 'dive'), { recursive: true });
  await writeFile(path.join(input.staging, 'dive', 'manifest.json'), diveManifestJson);
  return diveManifestJson;
}

async function writeReused(staging: string, tile: PublishedTile): Promise<DraftTile> {
  await mkdir(path.join(staging, tile.kind), { recursive: true });
  await writeFile(path.join(staging, tile.kind, `${tile.id}.json`), tile.body);
  return {
    id: tile.id,
    kind: tile.kind,
    bbox: tile.bbox,
    file: tile.file,
    bytes: tile.bytes,
    sha256: tile.sha256,
    model: tile.model,
    modelRunAt: tile.modelRunAt,
    reused: true,
  };
}

async function writeReusedDive(staging: string, tile: PublishedDiveTile): Promise<DiveDraftTile> {
  await mkdir(path.join(staging, 'dive'), { recursive: true });
  await writeFile(path.join(staging, 'dive', `${tile.id}.json`), tile.body);
  return {
    id: tile.id,
    kind: 'dive',
    bbox: tile.bbox,
    file: tile.file,
    bytes: tile.bytes,
    sha256: tile.sha256,
    model: tile.model,
    modelRunAt: tile.modelRunAt,
    reused: true,
  };
}

async function writeDiveTile(staging: string, tile: Tile, forecast: DiveForecast): Promise<DiveDraftTile> {
  const json = serializeDiveTile(forecast);
  const file = path.posix.join('dive', `${tile.id}.json`);
  await mkdir(path.join(staging, 'dive'), { recursive: true });
  await writeFile(path.join(staging, 'dive', `${tile.id}.json`), json);
  return {
    id: tile.id,
    kind: 'dive',
    bbox: tile.bbox,
    file,
    bytes: Buffer.byteLength(json),
    sha256: createHash('sha256').update(json).digest('hex'),
    model: forecast.model,
    modelRunAt: forecast.modelRunAt,
  };
}

async function writeTile(
  staging: string,
  tile: Tile,
  kind: 'wind' | 'current',
  forecast: NeutralForecast,
): Promise<DraftTile> {
  const json = serializeTile(forecast);
  const file = path.posix.join(kind, `${tile.id}.json`);
  await mkdir(path.join(staging, kind), { recursive: true });
  await writeFile(path.join(staging, kind, `${tile.id}.json`), json);
  return {
    id: tile.id,
    kind,
    bbox: tile.bbox,
    file,
    bytes: Buffer.byteLength(json),
    sha256: createHash('sha256').update(json).digest('hex'),
    model: forecast.model,
    modelRunAt: forecast.modelRunAt,
  };
}

function pagesIndexHtml(): string {
  return `<!DOCTYPE html>
<html lang="da">
<head>
  <meta charset="utf-8">
  <title>sejl-sikkert-data</title>
</head>
<body>
  <h1>sejl-sikkert-data</h1>
  <p>Kompakte vind- og strømfliser for danske farvande. Oversigten ligger i <a href="manifest.json">manifest.json</a>.</p>
  <p>Dykkerfliser med dybdestrøm og vandtemperatur ligger i <a href="dive/manifest.json">dive/manifest.json</a>. De hentes kun, når Dykker-tilstand er slået til.</p>
  <p>${DATA_ATTRIBUTION}. Dataene er under <a href="${DATA_LICENSE_URL}">${DATA_LICENSE}</a>.</p>
</body>
</html>
`;
}

function diveManifestFor(tiles: readonly DiveDraftTile[], omitted: readonly DiveOmittedTile[]): DiveManifest {
  const generatedAt = formatUtc(new Date());
  const generatedMs = Date.parse(generatedAt);
  const aged: DiveManifestTile[] = tiles.map((tile) => ({
    ...tile,
    ageMs: generatedMs - Date.parse(tile.modelRunAt),
  }));
  const seen = new Set<string>();
  const modelRuns: DiveManifest['modelRuns'] = [];
  for (const tile of aged) {
    const key = `${tile.model}|${tile.modelRunAt}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    modelRuns.push({ kind: 'dive', model: tile.model, modelRunAt: tile.modelRunAt });
  }
  return {
    generatedAt,
    formatVersion: DIVE_FORMAT_VERSION,
    attribution: DATA_ATTRIBUTION,
    license: DATA_LICENSE,
    licenseUrl: DATA_LICENSE_URL,
    depthLevels: ['surface', '5m', '10m', 'bottom'],
    mapping: mappingDocument(),
    modelRuns,
    tiles: aged,
    omitted: [...omitted],
  };
}

function manifestFor(tiles: readonly DraftTile[], omitted: readonly OmittedTile[]): Manifest {
  const generatedAt = formatUtc(new Date());
  const generatedMs = Date.parse(generatedAt);
  const aged: ManifestTile[] = tiles.map((tile) => ({
    ...tile,
    ageMs: generatedMs - Date.parse(tile.modelRunAt),
  }));
  const seen = new Set<string>();
  const modelRuns: Manifest['modelRuns'] = [];
  for (const tile of aged) {
    const key = `${tile.kind}|${tile.model}|${tile.modelRunAt}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    modelRuns.push({ kind: tile.kind, model: tile.model, modelRunAt: tile.modelRunAt });
  }
  return {
    generatedAt,
    formatVersion: FORMAT_VERSION,
    attribution: DATA_ATTRIBUTION,
    license: DATA_LICENSE,
    licenseUrl: DATA_LICENSE_URL,
    modelRuns,
    tiles: aged,
    omitted: [...omitted],
  };
}

async function publishStaging(staging: string, outDir: string, backup: string): Promise<void> {
  await rm(backup, { recursive: true, force: true });
  const hadPrevious = existsSync(outDir);
  if (hadPrevious) {
    await rename(outDir, backup);
  }
  try {
    await rename(staging, outDir);
  } catch (error) {
    if (hadPrevious) {
      await rename(backup, outDir);
    }
    throw error;
  }
  await rm(backup, { recursive: true, force: true });
}
