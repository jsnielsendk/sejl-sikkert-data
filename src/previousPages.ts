/**
 * Last good tile from the Pages site that is already published.
 * A reused tile keeps that publish's bytes and modelRunAt.
 */

import { createHash } from 'node:crypto';

import { PAGES_BASE_URL, PAGES_MANIFEST_URL, type Bbox } from './config';

export type PublishedTile = {
  id: string;
  kind: 'wind' | 'current';
  bbox: Bbox;
  file: string;
  bytes: number;
  sha256: string;
  model: string;
  modelRunAt: string;
  body: Uint8Array;
};

export type PreviousPages = {
  getTile(id: string, kind: 'wind' | 'current'): Promise<PublishedTile | null>;
};

type ManifestEntry = {
  id: string;
  kind: 'wind' | 'current';
  bbox: Bbox;
  file: string;
  sha256: string;
  model: string;
  modelRunAt: string;
};

function defaultLog(line: string): void {
  if (process.env.VITEST === 'true') {
    return;
  }
  console.error(line);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function bboxOf(value: unknown): Bbox | null {
  if (!isRecord(value)) {
    return null;
  }
  const west = value.west;
  const south = value.south;
  const east = value.east;
  const north = value.north;
  if (
    typeof west !== 'number' ||
    typeof south !== 'number' ||
    typeof east !== 'number' ||
    typeof north !== 'number' ||
    !Number.isFinite(west) ||
    !Number.isFinite(south) ||
    !Number.isFinite(east) ||
    !Number.isFinite(north) ||
    west >= east ||
    south >= north
  ) {
    return null;
  }
  return { west, south, east, north };
}

function entryOf(value: unknown): ManifestEntry | null {
  if (!isRecord(value)) {
    return null;
  }
  const id = value.id;
  const kind = value.kind;
  const bbox = bboxOf(value.bbox);
  const model = value.model;
  const modelRunAt = value.modelRunAt;
  const sha256 = value.sha256;
  if (typeof id !== 'string' || !/^r\d+c\d+$/.test(id) || (kind !== 'wind' && kind !== 'current')) {
    return null;
  }
  if (!bbox || typeof model !== 'string' || model.trim() === '') {
    return null;
  }
  if (typeof modelRunAt !== 'string' || Number.isNaN(Date.parse(modelRunAt))) {
    return null;
  }
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) {
    return null;
  }
  const file = `${kind}/${id}.json`;
  if (value.file !== file) {
    return null;
  }
  return { id, kind, bbox, file, sha256, model, modelRunAt };
}

export function publishedTileUrl(file: string, cacheKey: string): string {
  const url = new URL(file, PAGES_BASE_URL);
  url.searchParams.set('t', cacheKey);
  return url.toString();
}

export function createPublishedPrevious(input?: {
  manifestUrl?: string;
  fetchImpl?: typeof fetch;
  cacheKey?: string;
  log?: (line: string) => void;
}): PreviousPages {
  const fetchImpl = input?.fetchImpl ?? fetch;
  const log = input?.log ?? defaultLog;
  const cacheKey = input?.cacheKey ?? String(Date.now());
  const manifestUrl = new URL(input?.manifestUrl ?? PAGES_MANIFEST_URL);
  manifestUrl.searchParams.set('t', cacheKey);
  let manifest: Promise<Map<string, ManifestEntry> | null> | undefined;

  function loadManifest(): Promise<Map<string, ManifestEntry> | null> {
    manifest ??= (async () => {
      try {
        const response = await fetchImpl(manifestUrl.toString(), { signal: AbortSignal.timeout(15_000) });
        if (!response.ok) {
          log(`published manifest HTTP ${response.status}`);
          return null;
        }
        const body = (await response.json()) as { tiles?: unknown };
        const entries = new Map<string, ManifestEntry>();
        if (Array.isArray(body.tiles)) {
          for (const item of body.tiles) {
            const entry = entryOf(item);
            if (entry) {
              entries.set(`${entry.kind}/${entry.id}`, entry);
            }
          }
        }
        return entries;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log(`published manifest unavailable: ${message}`);
        return null;
      }
    })();
    return manifest;
  }

  return {
    async getTile(id, kind) {
      const entries = await loadManifest();
      const entry = entries?.get(`${kind}/${id}`);
      if (!entry) {
        return null;
      }
      try {
        const response = await fetchImpl(publishedTileUrl(entry.file, cacheKey), {
          signal: AbortSignal.timeout(20_000),
        });
        if (!response.ok) {
          log(`published tile ${kind}/${id} HTTP ${response.status}`);
          return null;
        }
        const body = new Uint8Array(await response.arrayBuffer());
        if (body.byteLength === 0) {
          log(`published tile ${kind}/${id} is empty`);
          return null;
        }
        const sha256 = createHash('sha256').update(body).digest('hex');
        if (sha256 !== entry.sha256) {
          log(`published tile ${kind}/${id} sha256 mismatch`);
          return null;
        }
        return {
          id: entry.id,
          kind: entry.kind,
          bbox: entry.bbox,
          file: entry.file,
          bytes: body.byteLength,
          sha256,
          model: entry.model,
          modelRunAt: entry.modelRunAt,
          body,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log(`published tile ${kind}/${id} unavailable: ${message}`);
        return null;
      }
    },
  };
}
