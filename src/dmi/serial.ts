/**
 * Serial DMI HTTP. Requests run one at a time with a pause between them.
 * 429 and 5xx retry at least three times, with Retry-After or exponential backoff.
 * Each attempt is logged. One URL stops at MAX_ATTEMPTS or when the retry budget is spent.
 */

import {
  MAX_ATTEMPTS,
  MAX_RETRY_AFTER_MS,
  MAX_RETRY_BUDGET_MS,
  REQUEST_PAUSE_MS,
  RETRY_BASE_MS,
} from '../config.ts';

export type DmiResponse = {
  status: number;
  body: Uint8Array;
  headers?: { get(name: string): string | null };
};

export type DmiHttp = (url: string) => Promise<DmiResponse>;

export type FetchStats = {
  calls: number;
  saw429: boolean;
};

export function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function capRetry(ms: number): number {
  return Math.min(Math.max(0, ms), MAX_RETRY_AFTER_MS);
}

/**
 * Milliseconds the Retry-After header asks for, before any cap.
 * A missing or unusable header is null. The value is not raised to the DMI pause.
 */
export function retryAfterRequestedMs(
  headers?: { get(name: string): string | null },
  nowMs: number = Date.now(),
): number | null {
  const header = headers?.get('retry-after')?.trim() ?? '';
  if (header === '') {
    return null;
  }
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const when = Date.parse(header);
  if (!Number.isNaN(when)) {
    return Math.max(0, when - nowMs);
  }
  return null;
}

/**
 * Wait after attempt `attempt` (0 is the first failure).
 * A Retry-After header is raised to at least the DMI pause, then capped.
 * Callers must abandon the URL when retryAfterRequestedMs is above that cap.
 * Without a header, the wait is exponential from RETRY_BASE_MS with jitter in the upper half.
 */
export function retryDelayMs(
  attempt: number,
  headers?: { get(name: string): string | null },
  random: () => number = Math.random,
  nowMs: number = Date.now(),
): number {
  const header = headers?.get('retry-after')?.trim() ?? '';
  if (header !== '') {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return capRetry(Math.max(REQUEST_PAUSE_MS, Math.round(seconds * 1000)));
    }
    const when = Date.parse(header);
    if (!Number.isNaN(when)) {
      return capRetry(Math.max(REQUEST_PAUSE_MS, when - nowMs));
    }
  }
  const exponential = Math.min(MAX_RETRY_AFTER_MS, RETRY_BASE_MS * 2 ** attempt);
  const low = Math.floor(exponential / 2);
  const unit = Math.min(1, Math.max(0, random()));
  return low + Math.floor(unit * (exponential - low));
}

function defaultDmiLog(line: string): void {
  if (process.env.VITEST === 'true') {
    return;
  }
  console.error(line);
}

function attemptLog(input: {
  log: (line: string) => void;
  attempt: number;
  status: number;
  url: string;
  retryInMs?: number;
  stop?: 'budget' | 'retry-after';
  error?: unknown;
}): void {
  const parts = [`DMI attempt ${input.attempt + 1}/${MAX_ATTEMPTS}`, `status=${input.status}`];
  if (input.retryInMs !== undefined) {
    parts.push(`retryInMs=${input.retryInMs}`);
  }
  if (input.stop) {
    parts.push(`stop=${input.stop}`);
  }
  if (input.error !== undefined) {
    const message = input.error instanceof Error ? input.error.message : String(input.error);
    parts.push(`error=${message}`);
  }
  parts.push(`url=${input.url}`);
  input.log(parts.join(' '));
}

function decodeJson(body: Uint8Array): unknown | null {
  if (body.byteLength === 0) {
    return null;
  }
  try {
    return JSON.parse(new TextDecoder().decode(body)) as unknown;
  } catch {
    return null;
  }
}

export async function fetchJson(input: {
  url: string;
  http: DmiHttp;
  sleep: (ms: number) => Promise<void>;
  stats: FetchStats;
  random?: () => number;
  nowMs?: () => number;
  log?: (line: string) => void;
}): Promise<{ status: number; json: unknown | null }> {
  const random = input.random ?? Math.random;
  const nowMs = input.nowMs ?? Date.now;
  const log = input.log ?? defaultDmiLog;
  let lastStatus = 0;
  let lastJson: unknown = null;
  let lastHeaders: DmiResponse['headers'];
  let lastError: unknown;
  let spent = 0;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    input.stats.calls += 1;
    lastError = undefined;
    try {
      const response = await input.http(input.url);
      if (response.status === 429) {
        input.stats.saw429 = true;
      }
      lastStatus = response.status;
      lastJson = decodeJson(response.body);
      lastHeaders = response.headers;
      if (!isRetryableStatus(response.status)) {
        if (attempt > 0) {
          attemptLog({ log, attempt, status: lastStatus, url: input.url });
        }
        return { status: lastStatus, json: lastJson };
      }
    } catch (error) {
      lastStatus = 0;
      lastJson = null;
      lastHeaders = undefined;
      lastError = error;
      if (attempt >= MAX_ATTEMPTS - 1) {
        attemptLog({ log, attempt, status: 0, url: input.url, error });
        throw error;
      }
    }
    const detail = { log, attempt, status: lastStatus, url: input.url, error: lastError };
    const requested = retryAfterRequestedMs(lastHeaders, nowMs());
    if (requested !== null && requested > MAX_RETRY_AFTER_MS) {
      attemptLog({ ...detail, stop: 'retry-after' });
      break;
    }
    if (attempt >= MAX_ATTEMPTS - 1) {
      attemptLog(detail);
      break;
    }
    const delay = retryDelayMs(attempt, lastHeaders, random, nowMs());
    if (spent + delay > MAX_RETRY_BUDGET_MS) {
      attemptLog({ ...detail, stop: 'budget' });
      break;
    }
    spent += delay;
    attemptLog({ ...detail, retryInMs: delay });
    await input.sleep(delay);
  }
  return { status: lastStatus, json: lastJson };
}

export function createSerialClient(input: {
  http: DmiHttp;
  sleep: (ms: number) => Promise<void>;
  stats: FetchStats;
  pauseMs?: number;
  log?: (line: string) => void;
}): (url: string) => Promise<{ status: number; json: unknown | null }> {
  const pauseMs = input.pauseMs ?? REQUEST_PAUSE_MS;
  let primed = false;
  return async (url) => {
    if (primed && pauseMs > 0) {
      await input.sleep(pauseMs);
    }
    primed = true;
    return fetchJson({
      url,
      http: input.http,
      sleep: input.sleep,
      stats: input.stats,
      log: input.log,
    });
  };
}

export async function defaultHttp(url: string): Promise<DmiResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 90_000);
  try {
    const response = await fetch(url, {
      headers: {
        Accept: 'application/prs.coverage+json, application/json;q=0.9',
        'User-Agent': 'sejl-sikkert-data/1.0 (serial; no-api-key)',
      },
      signal: controller.signal,
    });
    return {
      status: response.status,
      body: new Uint8Array(await response.arrayBuffer()),
      headers: { get: (name) => response.headers.get(name) },
    };
  } finally {
    clearTimeout(timer);
  }
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
