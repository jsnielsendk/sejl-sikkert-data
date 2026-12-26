/**
 * Grid and bounding box for the Danish waters tiles.
 * The outer box is the Denmark region from sejl-sikkert-app
 * src/regions/regions.ts at aa67b261981f151cc7869945ec0bcfb0f8917719.
 * Four rows by five columns give 20 tiles of about 100 km.
 */

/** App commit whose original sources are hashed in src/app/checksums.json. */
export const APP_COMMIT = '58056c45ebf0fd0af913325528f8a61fc6656402';

export const DENMARK_BOUNDS = {
  west: 7.5,
  south: 54.4,
  east: 15.5,
  north: 58.2,
} as const;

export const TILE_ROWS = 4;
export const TILE_COLS = 5;

/** Published dkss_idw extent (crs84). Tiles fully inside it use that model. */
export const DKSS_IDW_EXTENT = {
  west: 9.34,
  south: 53.587,
  east: 14.826,
  north: 57.596,
} as const;

export const HARMONIE_COLLECTION = 'harmonie_dini_sf';
export const DKSS_IDW_COLLECTION = 'dkss_idw';
export const DKSS_NSBS_COLLECTION = 'dkss_nsbs';

export const FORMAT_VERSION = '1';

export const PAGES_BASE_URL = 'https://jsnielsendk.github.io/sejl-sikkert-data/';

export const PAGES_MANIFEST_URL = `${PAGES_BASE_URL}manifest.json`;

export const PAGES_DIVE_MANIFEST_URL = `${PAGES_BASE_URL}dive/manifest.json`;

/** Comma-separated tile ids whose DMI cubes must answer HTTP 429. Proof only. */
export const FORCE_429_ENV = 'FORCE_DMI_429_TILES';

const FORCED_TILE_ID = /^r\d+c\d+$/;

export function forced429TileIds(env: NodeJS.ProcessEnv = process.env): ReadonlySet<string> {
  const raw = env[FORCE_429_ENV] ?? '';
  return new Set(
    raw
      .split(',')
      .map((item) => item.trim())
      .filter((item) => FORCED_TILE_ID.test(item)),
  );
}

export const DATA_ATTRIBUTION = 'Kilde: DMI (Danmarks Meteorologiske Institut), bearbejdet';
export const DATA_LICENSE = 'CC BY 4.0';
export const DATA_LICENSE_URL = 'https://creativecommons.org/licenses/by/4.0/';

/**
 * Pages-stale alarm (a). A collection that is still not on DMI's newest run
 * becomes an alarm only after the run has been published for longer than this.
 * Exactly this duration stays closed.
 */
export const WATCHDOG_PUBLISH_LAG_MS = 60 * 60 * 1000;

/**
 * Pages-stale alarm (b). A collection model run older than this is an alarm
 * even when it is the newest run DMI offers. Exactly this duration stays closed.
 */
export const WATCHDOG_RUN_AGE_MS = 10 * 60 * 60 * 1000;

/**
 * Pause between DMI calls, including each tile cube. Retries use a separate backoff.
 * Raise `DMI_PAUSE_MS` when 429s are frequent.
 */
export const REQUEST_PAUSE_MS = 2000;

export const PAUSE_ENV = 'DMI_PAUSE_MS';

/**
 * One try plus retries. A 429 or 5xx stops after this many calls even when
 * the retry budget still has time left.
 */
export const MAX_ATTEMPTS = 6;

/**
 * First 429 wait when DMI sends no Retry-After. Later waits double until the
 * single-wait cap. Jitter picks a value from half of that delay up to the full delay.
 */
export const RETRY_BASE_MS = 20_000;

/**
 * Upper bound for one retry wait. A Retry-After above this abandons the URL.
 * Shorter Retry-After values are waited out. Exponential backoff is capped here too.
 */
export const MAX_RETRY_AFTER_MS = 120_000;

/**
 * Sum of retry waits for a single URL. Stops the loop before one tile can
 * sit until the 30 minute job timeout.
 * The calls themselves are not counted: up to 6 requests can each take the
 * 90 second defaultHttp timeout on top of this budget.
 */
export const MAX_RETRY_BUDGET_MS = 360_000;

export function pauseMsFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[PAUSE_ENV];
  if (raw === undefined || raw.trim() === '') {
    return REQUEST_PAUSE_MS;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${PAUSE_ENV} must be a non-negative number of milliseconds.`);
  }
  return value;
}

/**
 * Total wall-clock budget for the dive phase. Weather tiles are fetched first;
 * this cap stops further DMI dive calls so a slow or retrying dive phase cannot
 * consume the 30 minute job timeout and block publishing ordinary weather tiles.
 */
export const DIVE_PHASE_MAX_MS = 10 * 60 * 1000;

export const DIVE_PHASE_MAX_MS_ENV = 'DIVE_PHASE_MAX_MS';

/** Stop further DMI dive fetches after this many consecutive dive-tile failures. */
export const DIVE_MAX_CONSECUTIVE_FAILURES = 3;

export const DIVE_MAX_CONSECUTIVE_FAILURES_ENV = 'DIVE_MAX_CONSECUTIVE_FAILURES';

export function divePhaseMaxMsFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[DIVE_PHASE_MAX_MS_ENV];
  if (raw === undefined || raw.trim() === '') {
    return DIVE_PHASE_MAX_MS;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${DIVE_PHASE_MAX_MS_ENV} must be a non-negative number of milliseconds.`);
  }
  return value;
}

export function diveMaxConsecutiveFailuresFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[DIVE_MAX_CONSECUTIVE_FAILURES_ENV];
  if (raw === undefined || raw.trim() === '') {
    return DIVE_MAX_CONSECUTIVE_FAILURES;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${DIVE_MAX_CONSECUTIVE_FAILURES_ENV} must be an integer of at least 1.`);
  }
  return value;
}

export type Bbox = {
  west: number;
  south: number;
  east: number;
  north: number;
};

export type Tile = {
  id: string;
  bbox: Bbox;
};

export function tilesFromConfig(
  bounds: Bbox = DENMARK_BOUNDS,
  rows = TILE_ROWS,
  cols = TILE_COLS,
): Tile[] {
  const height = (bounds.north - bounds.south) / rows;
  const width = (bounds.east - bounds.west) / cols;
  const tiles: Tile[] = [];
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      const south = bounds.south + row * height;
      const west = bounds.west + col * width;
      tiles.push({
        id: `r${row}c${col}`,
        bbox: {
          west,
          south,
          east: col === cols - 1 ? bounds.east : bounds.west + (col + 1) * width,
          north: row === rows - 1 ? bounds.north : bounds.south + (row + 1) * height,
        },
      });
    }
  }
  return tiles;
}

export function currentCollection(tile: Tile): typeof DKSS_IDW_COLLECTION | typeof DKSS_NSBS_COLLECTION {
  const box = tile.bbox;
  const inside =
    box.west >= DKSS_IDW_EXTENT.west &&
    box.east <= DKSS_IDW_EXTENT.east &&
    box.south >= DKSS_IDW_EXTENT.south &&
    box.north <= DKSS_IDW_EXTENT.north;
  return inside ? DKSS_IDW_COLLECTION : DKSS_NSBS_COLLECTION;
}
