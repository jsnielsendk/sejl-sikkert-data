/**
 * Hourly Pages watchdog.
 * Data is fresh when every collection in the manifest is on the newest run DMI
 * offers. build-deploy is forced only when DMI has a newer run, or the manifest
 * cannot be read. The pages-stale issue opens when a newer run has been
 * published for longer than WATCHDOG_PUBLISH_LAG_MS, or a model run is older
 * than WATCHDOG_RUN_AGE_MS. Both limits live in src/config.ts.
 * Cloudflare Cron replaces this workflow once Jacob's account exists.
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { PAGES_MANIFEST_URL, WATCHDOG_PUBLISH_LAG_MS, WATCHDOG_RUN_AGE_MS } from '../src/config.ts';
import { latestInstanceRun } from './buildDecision.ts';
import { publishedManifestUrl } from './manifestFreshness.ts';
import { createSerialClient, defaultHttp, delay, type DmiHttp } from '../src/dmi/serial.ts';

export { WATCHDOG_PUBLISH_LAG_MS, WATCHDOG_RUN_AGE_MS };

export const STALE_ISSUE_TITLE = 'Pages-data er ikke friske';

/** Issues opened by the previous 6-hour rule. Still closed when the new rule holds. */
export const STALE_ISSUE_TITLE_LEGACY = 'Pages-data ældre end 6 t';

const STALE_TITLES = new Set([STALE_ISSUE_TITLE, STALE_ISSUE_TITLE_LEGACY]);

export const STALE_LABEL = 'pages-stale';

/** State issue. Not an alarm. Remembers the first time a run was seen offered. */
export const SEEN_ISSUE_TITLE = 'watchdog-dmi-seen';

/** Do not force another build-deploy until one hour after the previous successful force. */
export const WATCHDOG_COOLDOWN_MS = 1 * 60 * 60 * 1000;

/** display_title of a build-deploy run started with force=true. */
export const WATCHDOG_FORCE_TITLE = 'watchdog-force';

/** build-deploy is always dispatched on main. A branch SHA must not be the ref. */
export function buildDispatchRequest(): { ref: 'main'; inputs: { force: 'true' } } {
  return { ref: 'main', inputs: { force: 'true' } };
}

/** stale-test is only a manual workflow_dispatch. Schedule always runs live. */
export function selectWatchdogJob(input: {
  eventName: string;
  scenario?: string;
}): 'stale-test' | 'live' | 'none' {
  if (input.eventName === 'workflow_dispatch' && input.scenario === 'stale-test') {
    return 'stale-test';
  }
  if (input.eventName === 'schedule' || input.eventName === 'workflow_dispatch') {
    return 'live';
  }
  return 'none';
}

const ACTIVE_RUN = new Set(['queued', 'in_progress', 'waiting', 'requested', 'pending']);

export type ModelClock = {
  modelRunAt: string;
  ageMs: number;
  id?: string;
  kind?: string;
};

export type WatchdogAlarm = 'publish-lag' | 'run-age';

export type SeenUpdate = {
  model: string;
  modelRunAt: string;
  at: string;
};

export type WatchdogAge = {
  /** Alarm (a) or (b), or the manifest clock cannot be read. Opens or keeps pages-stale. */
  stale: boolean;
  /** DMI has a newer run than the manifest, or the clock is missing or in the future. */
  force: boolean;
  missing: boolean;
  ageMs: number | null;
  modelRunAt: string | null;
  oldest: ModelClock | null;
  reason: string;
  alarms: WatchdogAlarm[];
  seenUpdates: SeenUpdate[];
};

export type ManifestClock = {
  modelRunAt: string;
  id?: string;
  kind?: string;
  reused?: boolean;
  model?: string;
};

export type DmiOffer = {
  model: string;
  /** Newest instance inside 24 hours, or null when this collection did not answer. */
  modelRunAt: string | null;
  /** STAC properties.created for that run, or null when it was not requested or not usable. */
  publishedAt: string | null;
};

export function clocksFromManifest(body: unknown): {
  present: boolean;
  generatedAt: string | null;
  clocks: ManifestClock[];
} {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { present: false, generatedAt: null, clocks: [] };
  }
  const record = body as Record<string, unknown>;
  const generatedAt = typeof record.generatedAt === 'string' ? record.generatedAt : null;
  const tiles = Array.isArray(record.tiles) ? record.tiles : null;
  const runs = Array.isArray(record.modelRuns) ? record.modelRuns : null;
  if (generatedAt === null && tiles === null && runs === null) {
    return { present: false, generatedAt: null, clocks: [] };
  }
  const source = tiles && tiles.length > 0 ? tiles : (runs ?? []);
  const clocks: ManifestClock[] = [];
  for (const item of source) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const row = item as Record<string, unknown>;
    if (typeof row.modelRunAt !== 'string' || row.modelRunAt.trim() === '') {
      continue;
    }
    const clock: ManifestClock = {
      modelRunAt: row.modelRunAt,
      id: typeof row.id === 'string' ? row.id : undefined,
      kind: row.kind === 'wind' || row.kind === 'current' ? row.kind : undefined,
      reused: row.reused === true,
    };
    if (typeof row.model === 'string' && row.model.trim() !== '') {
      clock.model = row.model.trim();
    }
    clocks.push(clock);
  }
  return { present: true, generatedAt, clocks };
}

export type CollectionRun = {
  model: string;
  modelRunAt: string;
};

/** Oldest modelRunAt of each model named on tiles or modelRuns. */
export function collectionsFromManifest(body: unknown): CollectionRun[] {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return [];
  }
  const record = body as Record<string, unknown>;
  const rows = [
    ...(Array.isArray(record.tiles) ? record.tiles : []),
    ...(Array.isArray(record.modelRuns) ? record.modelRuns : []),
  ];
  const oldest = new Map<string, string>();
  for (const item of rows) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const row = item as Record<string, unknown>;
    const model = typeof row.model === 'string' ? row.model.trim() : '';
    const modelRunAt = typeof row.modelRunAt === 'string' ? row.modelRunAt.trim() : '';
    const parsed = Date.parse(modelRunAt);
    if (model === '' || Number.isNaN(parsed)) {
      continue;
    }
    const iso = new Date(parsed).toISOString();
    const prev = oldest.get(model);
    if (!prev || parsed < Date.parse(prev)) {
      oldest.set(model, iso);
    }
  }
  return [...oldest.entries()]
    .sort((left, right) => left[0].localeCompare(right[0]))
    .map(([model, modelRunAt]) => ({ model, modelRunAt }));
}

export function seenKey(model: string, modelRunAt: string): string {
  return `${model}|${modelRunAt}`;
}

function unreadable(reason: string, missing: boolean): WatchdogAge {
  return {
    stale: true,
    force: true,
    missing,
    ageMs: null,
    modelRunAt: null,
    oldest: null,
    reason,
    alarms: [],
    seenUpdates: [],
  };
}

/**
 * Fresh means every named collection is on the newest run DMI offers, and no
 * model run is older than WATCHDOG_RUN_AGE_MS. Force only when DMI's newest
 * run is newer than the manifest, or the clock cannot be read. A run older
 * than that limit does not force a build when DMI has nothing newer.
 * Exactly the publish lag and exactly the run age stay closed.
 */
export function decideWatchdogAge(input: {
  nowMs: number;
  manifestPresent: boolean;
  modelRunAts: readonly ManifestClock[];
  collections?: readonly CollectionRun[];
  offers?: readonly DmiOffer[];
  firstSeen?: Readonly<Record<string, string>>;
  publishLagMs?: number;
  runAgeMs?: number;
  log?: (line: string) => void;
}): WatchdogAge {
  const publishLagMs = input.publishLagMs ?? WATCHDOG_PUBLISH_LAG_MS;
  const runAgeMs = input.runAgeMs ?? WATCHDOG_RUN_AGE_MS;
  const log = input.log ?? (() => undefined);
  if (!input.manifestPresent) {
    return unreadable('manifest missing', true);
  }
  const clocks: ModelClock[] = [];
  for (const item of input.modelRunAts) {
    const parsed = Date.parse(item.modelRunAt);
    if (Number.isNaN(parsed)) {
      continue;
    }
    clocks.push({
      modelRunAt: new Date(parsed).toISOString(),
      ageMs: input.nowMs - parsed,
      id: item.id,
      kind: item.kind,
    });
  }
  const collections =
    input.collections ??
    collectionsFromClocks(input.modelRunAts);
  if (clocks.length === 0 && collections.length === 0) {
    return unreadable('modelRunAt missing', true);
  }
  const future = clocks.find((clock) => clock.ageMs < 0);
  const futureCollection = collections.find((collection) => Date.parse(collection.modelRunAt) > input.nowMs);
  if (future || futureCollection) {
    const modelRunAt = future?.modelRunAt ?? new Date(Date.parse(futureCollection?.modelRunAt ?? '')).toISOString();
    return {
      stale: true,
      force: true,
      missing: false,
      ageMs: future?.ageMs ?? input.nowMs - Date.parse(modelRunAt),
      modelRunAt,
      oldest: future ?? null,
      reason: `modelRunAt is in the future modelRunAt=${modelRunAt}`,
      alarms: [],
      seenUpdates: [],
    };
  }
  const oldest = clocks.reduce<ModelClock | null>(
    (left, right) => (left === null || right.ageMs >= left.ageMs ? right : left),
    null,
  );
  const byModel = new Map<string, string>();
  for (const collection of collections) {
    byModel.set(collection.model, collection.modelRunAt);
  }
  const offers = new Map<string, DmiOffer>();
  for (const offer of input.offers ?? []) {
    offers.set(offer.model, offer);
  }
  const alarms: WatchdogAlarm[] = [];
  const reasons: string[] = [];
  const seenUpdates: SeenUpdate[] = [];
  let force = false;
  let offending: ModelClock | null = null;
  const aged: { label: string; modelRunAt: string; ageMs: number }[] = [];
  for (const clock of clocks) {
    aged.push({ label: 'manifest', modelRunAt: clock.modelRunAt, ageMs: clock.ageMs });
  }
  for (const [model, modelRunAt] of byModel) {
    const parsed = Date.parse(modelRunAt);
    if (Number.isNaN(parsed)) {
      continue;
    }
    const ageMs = input.nowMs - parsed;
    if (aged.some((row) => row.modelRunAt === new Date(parsed).toISOString() && row.ageMs === ageMs)) {
      const match = aged.find((row) => row.modelRunAt === new Date(parsed).toISOString());
      if (match) {
        match.label = model;
      }
      continue;
    }
    aged.push({ label: model, modelRunAt: new Date(parsed).toISOString(), ageMs });
  }
  for (const run of aged) {
    if (run.ageMs > runAgeMs) {
      if (!alarms.includes('run-age')) {
        alarms.push('run-age');
      }
      reasons.push(`alarm=b model=${run.label} ageMs=${run.ageMs} modelRunAt=${run.modelRunAt}`);
      offending = offending ?? clockFor(clocks, run.modelRunAt) ?? oldest;
    }
  }

  for (const [model, manifestRun] of byModel) {
    const offer = offers.get(model);
    if (!offer?.modelRunAt) {
      if (offer && offer.modelRunAt === null) {
        log(`dmi unavailable model=${model}`);
      }
      continue;
    }
    const dmiMs = Date.parse(offer.modelRunAt);
    const manifestMs = Date.parse(manifestRun);
    if (Number.isNaN(dmiMs) || Number.isNaN(manifestMs) || dmiMs <= manifestMs) {
      continue;
    }
    force = true;
    const publishedMs = resolvePublishedMs({
      model,
      modelRunAt: new Date(dmiMs).toISOString(),
      publishedAt: offer.publishedAt,
      nowMs: input.nowMs,
      firstSeen: input.firstSeen ?? {},
      seenUpdates,
      log,
    });
    const lagMs = input.nowMs - publishedMs;
    reasons.push(
      `force model=${model} dmi=${new Date(dmiMs).toISOString()} manifest=${new Date(manifestMs).toISOString()} lagMs=${lagMs}`,
    );
    if (lagMs > publishLagMs) {
      alarms.push('publish-lag');
      reasons.push(`alarm=a model=${model} lagMs=${lagMs} publishedMs=${publishedMs}`);
      offending = offending ?? clockFor(clocks, new Date(manifestMs).toISOString()) ?? oldest;
    }
  }

  const stale = alarms.length > 0;
  if (!stale && !force) {
    const ageMs = oldest?.ageMs ?? null;
    reasons.push(
      `fresh ageMs=${ageMs ?? 'none'} modelRunAt=${oldest?.modelRunAt ?? 'none'}`,
    );
  }
  return {
    stale,
    force,
    missing: false,
    ageMs: oldest?.ageMs ?? null,
    modelRunAt: oldest?.modelRunAt ?? null,
    oldest: offending ?? oldest,
    reason: reasons.join('; '),
    alarms,
    seenUpdates,
  };
}

function clockFor(clocks: readonly ModelClock[], modelRunAt: string): ModelClock | null {
  return clocks.find((clock) => clock.modelRunAt === modelRunAt) ?? null;
}

function collectionsFromClocks(clocks: readonly ManifestClock[]): CollectionRun[] {
  const oldest = new Map<string, string>();
  for (const clock of clocks) {
    if (!clock.model) {
      continue;
    }
    const parsed = Date.parse(clock.modelRunAt);
    if (Number.isNaN(parsed)) {
      continue;
    }
    const iso = new Date(parsed).toISOString();
    const prev = oldest.get(clock.model);
    if (!prev || parsed < Date.parse(prev)) {
      oldest.set(clock.model, iso);
    }
  }
  return [...oldest.entries()].map(([model, modelRunAt]) => ({ model, modelRunAt }));
}

function resolvePublishedMs(input: {
  model: string;
  modelRunAt: string;
  publishedAt: string | null;
  nowMs: number;
  firstSeen: Readonly<Record<string, string>>;
  seenUpdates: SeenUpdate[];
  log: (line: string) => void;
}): number {
  const published = Date.parse(input.publishedAt ?? '');
  if (input.publishedAt && !Number.isNaN(published) && published <= input.nowMs) {
    return published;
  }
  const why = !input.publishedAt
    ? 'missing'
    : Number.isNaN(published)
      ? 'invalid'
      : 'future';
  const key = seenKey(input.model, input.modelRunAt);
  const remembered = Date.parse(input.firstSeen[key] ?? '');
  const atMs = !Number.isNaN(remembered) && remembered <= input.nowMs ? remembered : input.nowMs;
  if (Number.isNaN(remembered) || remembered !== atMs) {
    input.seenUpdates.push({
      model: input.model,
      modelRunAt: input.modelRunAt,
      at: new Date(atMs).toISOString(),
    });
  }
  input.log(
    `publish time missing model=${input.model} run=${input.modelRunAt} reason=${why} firstSeen=${new Date(atMs).toISOString()}`,
  );
  return atMs;
}

export function formatAge(ageMs: number | null): string {
  if (ageMs === null) {
    return 'ukendt (manifest mangler)';
  }
  const hours = ageMs / 3_600_000;
  const sign = hours < 0 ? '-' : '';
  return `${sign}${Math.abs(hours).toFixed(1)} t (${ageMs} ms)`;
}

export function staleIssueBody(input: {
  ageMs: number | null;
  modelRunAt: string | null;
  tileId: string | null;
  kind: string | null;
  runId: string;
  error: string;
  checkedAt: string;
}): string {
  const tile = input.kind && input.tileId ? `${input.kind}/${input.tileId}` : 'manifest';
  return [
    'Pages-data er ikke friske.',
    '',
    `- Alder: ${formatAge(input.ageMs)}`,
    `- modelRunAt: ${input.modelRunAt ?? 'mangler'}`,
    `- Tile: ${tile}`,
    `- Seneste run-id: ${input.runId}`,
    `- Fejl: ${input.error}`,
    `- Tjekket: ${input.checkedAt}`,
    '',
    'Engineering Lead læser dette issue og melder til Chief of Staff.',
  ].join('\n');
}

export function freshIssueComment(input: { ageMs: number | null; modelRunAt: string | null }): string {
  return `Pages-data følger igen DMI's seneste kørsel, og ingen modelkørsel er over grænsen. Alder: ${formatAge(input.ageMs)}. modelRunAt: ${input.modelRunAt ?? 'mangler'}.`;
}

export type IssueOp =
  | { op: 'create'; title: string; body: string }
  | { op: 'update'; number: number; title: string; body: string }
  | { op: 'close'; number: number; comment: string };

export function planStaleIssueOps(input: {
  stale: boolean;
  openNumbers: readonly number[];
  body: string;
  closeComment: string;
}): IssueOp[] {
  const open = [...input.openNumbers]
    .filter((number) => Number.isInteger(number) && number > 0)
    .sort((left, right) => left - right);
  if (!input.stale) {
    return open.map((number) => ({ op: 'close', number, comment: input.closeComment }));
  }
  if (open.length === 0) {
    return [{ op: 'create', title: STALE_ISSUE_TITLE, body: input.body }];
  }
  const [keep, ...duplicates] = open;
  return [
    { op: 'update', number: keep ?? 0, title: STALE_ISSUE_TITLE, body: input.body },
    ...duplicates.map((number) => ({
      op: 'close' as const,
      number,
      comment: `Lukket som dublet. Ét åbent issue med titlen ${STALE_ISSUE_TITLE} er nok.`,
    })),
  ];
}

export type ListedRun = {
  id: number;
  status: string;
  createdAt: string;
  /** When the run started. Falls back to createdAt when the API has no start time. */
  startedAt?: string;
  /** workflow_dispatch is a manual or watchdog dispatch. schedule does not cool down. */
  event?: string;
  /** True only for the watchdog's own force=true dispatch. */
  force?: boolean;
  conclusion?: string | null;
};

/** A successful force=true dispatch. Schedules and failed builds do not count. */
export function countsTowardCooldown(run: ListedRun): boolean {
  return run.event === 'workflow_dispatch' && run.force === true && run.conclusion === 'success';
}

function runStartMs(run: ListedRun): number | null {
  const raw = (run.startedAt ?? run.createdAt).trim();
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Watch a build that is already queued. Otherwise wait out the cooldown measured
 * from the latest forced workflow_dispatch, not from scheduled runs. A schedule
 * that skips the build still starts about every 90 minutes, so counting it would
 * keep the cooldown alive and the watchdog would never force a rebuild.
 * `stale` means a build is due: DMI has a newer run than the manifest, or the
 * manifest cannot be read. It is not the pages-stale alarm. A failed build does
 * not keep the cooldown. A successful force still counts while DMI's newer run
 * is unpublished on Pages.
 */
export function chooseBuildRun(input: {
  stale: boolean;
  nowMs: number;
  runs: readonly ListedRun[];
  cooldownMs?: number;
}): {
  action: 'none' | 'watch' | 'start' | 'cooldown';
  runId: number | null;
} {
  if (!input.stale) {
    return { action: 'none', runId: null };
  }
  const active = input.runs
    .filter((run) => ACTIVE_RUN.has(run.status))
    .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));
  const newestActive = active[0];
  if (newestActive) {
    return { action: 'watch', runId: newestActive.id };
  }
  const cooldownMs = input.cooldownMs ?? WATCHDOG_COOLDOWN_MS;
  const latestForced = input.runs
    .filter((run) => countsTowardCooldown(run))
    .sort((left, right) => (runStartMs(right) ?? 0) - (runStartMs(left) ?? 0))[0];
  const started = latestForced ? runStartMs(latestForced) : null;
  if (latestForced && started !== null && input.nowMs - started < cooldownMs) {
    return { action: 'cooldown', runId: latestForced.id };
  }
  return { action: 'start', runId: null };
}

export type Github = {
  listOpenStale(): Promise<number[]>;
  ensureLabel(): Promise<void>;
  createIssue(title: string, body: string): Promise<number>;
  updateIssue(number: number, title: string, body: string): Promise<void>;
  comment(number: number, body: string): Promise<void>;
  closeIssue(number: number): Promise<void>;
};

export type DispatchResult = {
  runId: string | null;
  conclusion: string | null;
  error: string | null;
};

export type WatchdogResult = {
  action: string;
  issueNumber: number | null;
};

function tileOf(age: WatchdogAge): { tileId: string | null; kind: string | null } {
  return { tileId: age.oldest?.id ?? null, kind: age.oldest?.kind ?? null };
}

async function applyOps(
  github: Github,
  ops: readonly IssueOp[],
  log: (line: string) => void,
): Promise<number | null> {
  let created: number | null = null;
  for (const op of ops) {
    if (op.op === 'create') {
      await github.ensureLabel();
      created = await github.createIssue(op.title, op.body);
      log(`created issue #${created}`);
    } else if (op.op === 'update') {
      await github.ensureLabel();
      await github.updateIssue(op.number, op.title, op.body);
      created = op.number;
      log(`updated issue #${op.number}`);
    } else {
      await github.comment(op.number, op.comment);
      await github.closeIssue(op.number);
      log(`closed issue #${op.number}`);
    }
  }
  return created;
}

export type SeenStore = {
  read(): Promise<Record<string, string>>;
  write(seen: Record<string, string>): Promise<void>;
};

export async function runWatchdog(input: {
  scenario: 'live' | 'stale-test';
  nowMs: number;
  runId: string;
  log?: (line: string) => void;
  clock?: () => number;
  readManifest?: () => Promise<unknown | null>;
  /** One instances read per manifest collection, and at most one STAC read. */
  readDmi?: (models: readonly string[], manifestRuns: readonly CollectionRun[]) => Promise<DmiOffer[]>;
  seenStore?: SeenStore;
  dispatch?: () => Promise<DispatchResult>;
  github: Github;
}): Promise<WatchdogResult> {
  const log = input.log ?? ((line: string) => console.log(line));
  const clock = input.clock ?? (() => input.nowMs);
  const github = input.github;
  const seenStore = input.seenStore ?? memorySeen();

  if (input.scenario === 'stale-test') {
    const modelRunAt = new Date(input.nowMs - WATCHDOG_RUN_AGE_MS - 60 * 60 * 1000).toISOString();
    const age = decideWatchdogAge({
      nowMs: input.nowMs,
      manifestPresent: true,
      modelRunAts: [{ modelRunAt, id: 'r0c2', kind: 'current' }],
    });
    if (!age.stale) {
      throw new Error('stale-test clock was not stale');
    }
    log(`stale-test ${age.reason}`);
    const open = await github.listOpenStale();
    if (open.length > 0) {
      log(`stale-test left existing issue #${open[0]} open`);
      return { action: 'stale-test-left-open', issueNumber: open[0] ?? null };
    }
    const body = staleIssueBody({
      ageMs: age.ageMs,
      modelRunAt: age.modelRunAt,
      tileId: 'r0c2',
      kind: 'current',
      runId: input.runId,
      error: 'tvunget testscenario',
      checkedAt: new Date(input.nowMs).toISOString(),
    });
    const number = await applyOps(
      github,
      [{ op: 'create', title: STALE_ISSUE_TITLE, body }],
      log,
    );
    if (number === null) {
      throw new Error('stale-test did not create an issue');
    }
    await github.closeIssue(number);
    await github.comment(number, 'Lukket efter tvunget testscenario. Dette var ikke en drift-alarm.');
    log(`closed issue #${number}`);
    return { action: 'stale-test-closed', issueNumber: number };
  }

  const readManifest = input.readManifest ?? (async () => null);
  const dispatch = input.dispatch ?? (async () => ({ runId: null, conclusion: null, error: 'dispatch missing' }));
  let firstBody: unknown | null = null;
  try {
    firstBody = await readManifest();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(`manifest read failed: ${message}`);
  }
  const first = clocksFromManifest(firstBody);
  const collections = collectionsFromManifest(firstBody);
  const offers = await loadOffers(input.readDmi, collections, log);
  let seen: Record<string, string> = {};
  try {
    seen = await seenStore.read();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(`seen store read failed: ${message}`);
  }
  const age = decideWatchdogAge({
    nowMs: clock(),
    manifestPresent: first.present,
    modelRunAts: first.clocks,
    collections,
    offers,
    firstSeen: seen,
    log,
  });
  seen = await persistSeen(seenStore, seen, age.seenUpdates, log);
  log(age.reason);
  if (!age.force && !age.stale) {
    const open = await github.listOpenStale();
    await applyOps(
      github,
      planStaleIssueOps({
        stale: false,
        openNumbers: open,
        body: '',
        closeComment: freshIssueComment(age),
      }),
      log,
    );
    return { action: 'fresh', issueNumber: null };
  }

  let attempt: DispatchResult | null = null;
  let after = age;
  if (age.force) {
    log('watchdog attempt: dispatch build-deploy');
    try {
      attempt = await dispatch();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      attempt = { runId: null, conclusion: null, error: message };
    }
    log(
      `dispatch run=${attempt.runId ?? 'none'} conclusion=${attempt.conclusion ?? 'none'} error=${attempt.error ?? 'none'}`,
    );

    let secondBody: unknown | null = null;
    try {
      secondBody = await readManifest();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log(`manifest reread failed: ${message}`);
    }
    const second = clocksFromManifest(secondBody);
    const secondCollections = collectionsFromManifest(secondBody);
    after = decideWatchdogAge({
      nowMs: clock(),
      manifestPresent: second.present,
      modelRunAts: second.clocks,
      collections: secondCollections,
      offers,
      firstSeen: seen,
      log,
    });
    seen = await persistSeen(seenStore, seen, after.seenUpdates, log);
    log(`after attempt: ${after.reason}`);
  }
  const open = await github.listOpenStale();
  if (!after.stale) {
    await applyOps(
      github,
      planStaleIssueOps({
        stale: false,
        openNumbers: open,
        body: '',
        closeComment: freshIssueComment(after),
      }),
      log,
    );
    if (age.stale) {
      return { action: 'recovered', issueNumber: null };
    }
    if (!age.force || attempt === null) {
      return { action: 'fresh', issueNumber: null };
    }
    return {
      action: attempt.conclusion === 'cooldown' ? 'cooldown' : 'forced',
      issueNumber: null,
    };
  }
  const errorText = attempt
    ? after.missing
      ? `manifest mangler efter watchdog-forsøget. ${attempt.error ?? ''}`.trim()
      : [
          `Pages-data er stadig ikke friske efter build-deploy run ${attempt.runId ?? 'ingen'} (${attempt.conclusion ?? 'ukendt'})`,
          attempt.error ?? '',
        ]
          .filter((part) => part !== '')
          .join('. ')
    : after.reason;
  const where = tileOf(after);
  const body = staleIssueBody({
    ageMs: after.ageMs,
    modelRunAt: after.modelRunAt,
    tileId: where.tileId,
    kind: where.kind,
    runId: attempt?.runId ?? input.runId,
    error: errorText,
    checkedAt: new Date(clock()).toISOString(),
  });
  const number = await applyOps(
    github,
    planStaleIssueOps({
      stale: true,
      openNumbers: open,
      body,
      closeComment: '',
    }),
    log,
  );
  return { action: 'alarm', issueNumber: number };
}

type FetchLike = typeof fetch;

function apiHeaders(token: string, extra?: HeadersInit): Headers {
  const headers = new Headers(extra);
  headers.set('Accept', 'application/vnd.github+json');
  headers.set('Authorization', `Bearer ${token}`);
  headers.set('X-GitHub-Api-Version', '2022-11-28');
  headers.set('User-Agent', 'sejl-sikkert-data-watchdog');
  return headers;
}

async function apiJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text.trim() === '') {
    return null;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text.slice(0, 300);
  }
}

function clipBody(body: unknown): string {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

export function createGithub(input: {
  token: string;
  repository: string;
  fetchImpl?: FetchLike;
}): Github {
  const fetchImpl = input.fetchImpl ?? fetch;
  const base = `https://api.github.com/repos/${input.repository}`;
  async function call(path: string, init?: RequestInit): Promise<{ status: number; body: unknown }> {
    const response = await fetchImpl(`${base}${path}`, {
      ...init,
      headers: apiHeaders(input.token, init?.headers),
    });
    const body = await apiJson(response);
    return { status: response.status, body };
  }
  return {
    async listOpenStale() {
      const { status, body } = await call(`/issues?state=open&labels=${STALE_LABEL}&per_page=20`);
      if (status !== 200 || !Array.isArray(body)) {
        throw new Error(`list issues HTTP ${status}: ${clipBody(body)}`);
      }
      const numbers: number[] = [];
      for (const item of body) {
        if (!item || typeof item !== 'object') {
          continue;
        }
        const row = item as { number?: unknown; pull_request?: unknown; title?: unknown };
        if (row.pull_request || typeof row.number !== 'number') {
          continue;
        }
        if (typeof row.title !== 'string' || !STALE_TITLES.has(row.title)) {
          continue;
        }
        numbers.push(row.number);
      }
      return numbers;
    },
    async ensureLabel() {
      const { status, body } = await call('/labels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: STALE_LABEL,
          color: 'b60205',
          description: `Pages-data er ikke på DMI's seneste kørsel i mere end ${WATCHDOG_PUBLISH_LAG_MS / 3_600_000} time, eller en modelkørsel er over ${WATCHDOG_RUN_AGE_MS / 3_600_000} timer.`,
        }),
      });
      if (status === 201 || status === 200 || status === 422) {
        return;
      }
      throw new Error(`create label HTTP ${status}: ${clipBody(body)}`);
    },
    async createIssue(title, issueBody) {
      const { status, body } = await call('/issues', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title, body: issueBody, labels: [STALE_LABEL] }),
      });
      const number = body && typeof body === 'object' && 'number' in body ? body.number : null;
      if ((status !== 201 && status !== 200) || typeof number !== 'number') {
        throw new Error(`create issue HTTP ${status}: ${clipBody(body)}`);
      }
      return number;
    },
    async updateIssue(number, title, issueBody) {
      const { status, body } = await call(`/issues/${number}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title, body: issueBody, state: 'open', labels: [STALE_LABEL] }),
      });
      if (status !== 200) {
        throw new Error(`update issue HTTP ${status}: ${clipBody(body)}`);
      }
    },
    async comment(number, issueBody) {
      const { status, body } = await call(`/issues/${number}/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: issueBody }),
      });
      if (status !== 201 && status !== 200) {
        throw new Error(`comment HTTP ${status}: ${clipBody(body)}`);
      }
    },
    async closeIssue(number) {
      const { status, body } = await call(`/issues/${number}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ state: 'closed' }),
      });
      if (status !== 200) {
        throw new Error(`close issue HTTP ${status}: ${clipBody(body)}`);
      }
    },
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

type WorkflowRun = {
  id: number;
  status: string;
  conclusion: string | null;
  created_at: string;
  run_started_at: string | null;
  event: string;
  display_title: string | null;
};

function runsFrom(body: unknown): WorkflowRun[] {
  if (!body || typeof body !== 'object' || !('workflow_runs' in body)) {
    return [];
  }
  const list = (body as { workflow_runs?: unknown }).workflow_runs;
  if (!Array.isArray(list)) {
    return [];
  }
  const runs: WorkflowRun[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const row = item as Partial<WorkflowRun>;
    if (typeof row.id !== 'number' || typeof row.status !== 'string' || typeof row.created_at !== 'string') {
      continue;
    }
    const started =
      'run_started_at' in row && typeof row.run_started_at === 'string' ? row.run_started_at : null;
    runs.push({
      id: row.id,
      status: row.status,
      conclusion: typeof row.conclusion === 'string' ? row.conclusion : null,
      created_at: row.created_at,
      run_started_at: started,
      event: typeof row.event === 'string' ? row.event : '',
      display_title: typeof row.display_title === 'string' ? row.display_title : null,
    });
  }
  return runs;
}

export async function dispatchBuild(input: {
  token: string;
  repository: string;
  stale: boolean;
  fetchImpl?: FetchLike;
  sleepImpl?: (ms: number) => Promise<void>;
  nowMs?: () => number;
  log?: (line: string) => void;
  waitMs?: number;
  pollMs?: number;
}): Promise<DispatchResult> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const sleepImpl = input.sleepImpl ?? sleep;
  const nowMs = input.nowMs ?? Date.now;
  const log = input.log ?? ((line: string) => console.log(line));
  const waitMs = input.waitMs ?? 40 * 60 * 1000;
  const pollMs = input.pollMs ?? 15_000;
  const base = `https://api.github.com/repos/${input.repository}`;

  async function call(path: string, init?: RequestInit): Promise<{ status: number; body: unknown }> {
    const response = await fetchImpl(`${base}${path}`, {
      ...init,
      headers: apiHeaders(input.token, init?.headers),
    });
    return { status: response.status, body: await apiJson(response) };
  }

  async function listRuns(): Promise<WorkflowRun[]> {
    const { status, body } = await call('/actions/workflows/build-deploy.yml/runs?per_page=10');
    if (status !== 200) {
      throw new Error(`list runs HTTP ${status}: ${clipBody(body)}`);
    }
    return runsFrom(body);
  }

  const listed = await listRuns();
  const choice = chooseBuildRun({
    stale: input.stale,
    nowMs: nowMs(),
    runs: listed.map((run) => ({
      id: run.id,
      status: run.status,
      createdAt: run.created_at,
      startedAt: run.run_started_at ?? run.created_at,
      event: run.event,
      force: run.display_title === WATCHDOG_FORCE_TITLE,
      conclusion: run.conclusion,
    })),
  });
  if (choice.action === 'none') {
    return { runId: null, conclusion: null, error: null };
  }
  if (choice.action === 'cooldown') {
    return {
      runId: choice.runId === null ? null : String(choice.runId),
      conclusion: 'cooldown',
      error: `cooldown: seneste tvungne build-deploy run ${choice.runId} startede for under 1 time siden`,
    };
  }

  let runId = choice.runId;
  if (choice.action === 'start') {
    const started = nowMs();
    const { status, body } = await call('/actions/workflows/build-deploy.yml/dispatches', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildDispatchRequest()),
    });
    if (status !== 204 && status !== 200) {
      return { runId: null, conclusion: null, error: `workflow_dispatch HTTP ${status}: ${clipBody(body)}` };
    }
    log('workflow_dispatch accepted');
    const visibleUntil = started + 90_000;
    for (let poll = 0; poll < 45 && runId === null && nowMs() <= visibleUntil; poll += 1) {
      await sleepImpl(Math.min(pollMs, 2_000));
      const runs = await listRuns();
      const created = runs
        .filter((run) => run.event === 'workflow_dispatch' && Date.parse(run.created_at) >= started - 60_000)
        .sort((left, right) => Date.parse(right.created_at) - Date.parse(left.created_at));
      runId = created[0]?.id ?? null;
    }
    if (runId === null) {
      return { runId: null, conclusion: null, error: 'workflow_dispatch blev ikke synligt' };
    }
  }
  if (runId === null) {
    return { runId: null, conclusion: null, error: 'intet build-run' };
  }

  const watchId = runId;
  const deadline = nowMs() + waitMs;
  const maxPolls = Math.max(1, Math.ceil(waitMs / Math.max(pollMs, 1)) + 1);
  for (let poll = 0; poll < maxPolls && nowMs() <= deadline; poll += 1) {
    const { status, body } = await call(`/actions/runs/${watchId}`);
    if (status !== 200 || !body || typeof body !== 'object') {
      return { runId: String(watchId), conclusion: null, error: `run status HTTP ${status}` };
    }
    const row = body as { status?: unknown; conclusion?: unknown };
    const runStatus = typeof row.status === 'string' ? row.status : '';
    const conclusion = typeof row.conclusion === 'string' ? row.conclusion : null;
    if (runStatus === 'completed') {
      if (conclusion !== 'success') {
        return {
          runId: String(watchId),
          conclusion,
          error: `build-deploy run ${watchId} fejlede (${conclusion ?? 'ukendt'})`,
        };
      }
      return { runId: String(watchId), conclusion, error: null };
    }
    await sleepImpl(pollMs);
  }
  return {
    runId: String(watchId),
    conclusion: null,
    error: `build-deploy run ${watchId} blev ikke færdig inden for 40 min`,
  };
}

function memorySeen(initial: Record<string, string> = {}): SeenStore {
  let seen = { ...initial };
  return {
    async read() {
      return { ...seen };
    },
    async write(next) {
      seen = { ...next };
    },
  };
}

async function loadOffers(
  readDmi: ((models: readonly string[], manifestRuns: readonly CollectionRun[]) => Promise<DmiOffer[]>) | undefined,
  collections: readonly CollectionRun[],
  log: (line: string) => void,
): Promise<DmiOffer[]> {
  if (!readDmi || collections.length === 0) {
    return [];
  }
  try {
    return await readDmi(
      collections.map((collection) => collection.model),
      collections,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(`dmi read failed: ${message}`);
    return [];
  }
}

async function persistSeen(
  store: SeenStore,
  seen: Record<string, string>,
  updates: readonly SeenUpdate[],
  log: (line: string) => void,
): Promise<Record<string, string>> {
  if (updates.length === 0) {
    return seen;
  }
  const next = { ...seen };
  for (const update of updates) {
    next[seenKey(update.model, update.modelRunAt)] = update.at;
  }
  try {
    await store.write(next);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(`seen store write failed: ${message}`);
  }
  return next;
}

/** EDR instances. One call per collection. Ids in the future or older than 24 hours are ignored. */
export function collectionInstancesUrl(model: string): string {
  return `https://opendataapi.dmi.dk/v1/forecastedr/collections/${encodeURIComponent(model)}/instances`;
}

/**
 * DMI STAC accepts only sortorder=datetime,DESC. limit=1 is the latest forecast
 * step of the model run. properties.created on that item is when DMI stored it.
 * Steps are written in order, so that timestamp is when the run finished publishing.
 */
export function stacItemsUrl(model: string, modelRunAt: string): string {
  const run = modelRunAt.replace(/\.000Z$/, 'Z');
  return `https://opendataapi.dmi.dk/v1/forecastdata/collections/${encodeURIComponent(model)}/items?modelRun=${run}&limit=1&sortorder=datetime,DESC`;
}

export function publishedAtFromStac(payload: unknown, nowMs: number): string | null {
  if (!payload || typeof payload !== 'object' || !('features' in payload)) {
    return null;
  }
  const features = (payload as { features?: unknown }).features;
  if (!Array.isArray(features) || features.length === 0) {
    return null;
  }
  const feature = features[0];
  if (!feature || typeof feature !== 'object' || !('properties' in feature)) {
    return null;
  }
  const properties = (feature as { properties?: unknown }).properties;
  if (!properties || typeof properties !== 'object' || !('created' in properties)) {
    return null;
  }
  const created = (properties as { created?: unknown }).created;
  if (typeof created !== 'string') {
    return null;
  }
  const parsed = Date.parse(created);
  if (Number.isNaN(parsed) || parsed > nowMs) {
    return null;
  }
  return new Date(parsed).toISOString();
}

/** The lagging collection with the oldest manifest run. At most one STAC call. */
export function chooseStacModel(
  manifestRuns: readonly CollectionRun[],
  instances: ReadonlyMap<string, string | null>,
): string | null {
  let chosen: { model: string; manifestMs: number } | null = null;
  for (const run of manifestRuns) {
    const dmi = instances.get(run.model);
    if (!dmi) {
      continue;
    }
    const dmiMs = Date.parse(dmi);
    const manifestMs = Date.parse(run.modelRunAt);
    if (Number.isNaN(dmiMs) || Number.isNaN(manifestMs) || dmiMs <= manifestMs) {
      continue;
    }
    if (!chosen || manifestMs < chosen.manifestMs || (manifestMs === chosen.manifestMs && run.model < chosen.model)) {
      chosen = { model: run.model, manifestMs };
    }
  }
  return chosen?.model ?? null;
}

/**
 * One instances call per collection, then at most one STAC items call for the
 * collection that is furthest behind. Other lagging collections leave publishedAt
 * null so the caller can use the first time the run was seen.
 */
export async function readCollectionOffers(input: {
  models: readonly string[];
  manifestRuns: readonly CollectionRun[];
  nowMs: number;
  http: DmiHttp;
  sleep: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  pauseMs?: number;
}): Promise<DmiOffer[]> {
  const log = input.log ?? ((line: string) => console.log(line));
  const models = [...new Set(input.models)].sort((left, right) => left.localeCompare(right));
  const fetchOne = createSerialClient({
    http: input.http,
    sleep: input.sleep,
    stats: { calls: 0, saw429: false },
    pauseMs: input.pauseMs,
    log,
  });
  const instances = new Map<string, string | null>();
  for (const model of models) {
    const url = collectionInstancesUrl(model);
    const response = await fetchOne(url);
    const modelRunAt =
      response.status === 200 ? latestInstanceRun(response.json, input.nowMs) : null;
    instances.set(model, modelRunAt);
    log(`dmi instances model=${model} status=${response.status} modelRunAt=${modelRunAt ?? 'none'}`);
  }
  const stacModel = chooseStacModel(input.manifestRuns, instances);
  const published = new Map<string, string | null>();
  if (stacModel) {
    const run = instances.get(stacModel);
    if (run) {
      const response = await fetchOne(stacItemsUrl(stacModel, run));
      const created = response.status === 200 ? publishedAtFromStac(response.json, input.nowMs) : null;
      published.set(stacModel, created);
      log(`dmi stac model=${stacModel} status=${response.status} created=${created ?? 'none'}`);
    }
  }
  for (const model of models) {
    const dmi = instances.get(model);
    const manifest = input.manifestRuns.find((run) => run.model === model)?.modelRunAt ?? null;
    const behind =
      dmi !== null &&
      dmi !== undefined &&
      manifest !== null &&
      Date.parse(dmi) > Date.parse(manifest);
    if (behind && model !== stacModel) {
      log(`stac skipped model=${model} reason=one call used by ${stacModel}`);
    }
  }
  return models.map((model) => ({
    model,
    modelRunAt: instances.get(model) ?? null,
    publishedAt: published.get(model) ?? null,
  }));
}

const SEEN_START = '<!-- watchdog-seen -->';
const SEEN_END = '<!-- /watchdog-seen -->';

export function formatSeenBody(seen: Readonly<Record<string, string>>): string {
  return [
    'Watchdog husker her, hvornår en DMI-kørsel først blev set, når STAC ikke har et gyldigt properties.created.',
    'Dette er ikke en alarm.',
    '',
    SEEN_START,
    JSON.stringify(seen),
    SEEN_END,
    '',
  ].join('\n');
}

export function parseSeenBody(body: string): Record<string, string> {
  const start = body.indexOf(SEEN_START);
  const end = body.indexOf(SEEN_END);
  if (start < 0 || end < start) {
    return {};
  }
  const json = body.slice(start + SEEN_START.length, end).trim();
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const seen: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) {
        seen[key] = new Date(Date.parse(value)).toISOString();
      }
    }
    return seen;
  } catch {
    return {};
  }
}

function pruneSeen(seen: Readonly<Record<string, string>>, nowMs: number): Record<string, string> {
  const keep: Record<string, string> = {};
  const maxAge = 48 * 60 * 60 * 1000;
  for (const [key, value] of Object.entries(seen)) {
    const at = Date.parse(value);
    if (!Number.isNaN(at) && nowMs - at <= maxAge) {
      keep[key] = new Date(at).toISOString();
    }
  }
  return keep;
}

export function createSeenStore(input: {
  token: string;
  repository: string;
  fetchImpl?: FetchLike;
  nowMs?: () => number;
}): SeenStore {
  const fetchImpl = input.fetchImpl ?? fetch;
  const nowMs = input.nowMs ?? Date.now;
  const base = `https://api.github.com/repos/${input.repository}`;
  async function call(path: string, init?: RequestInit): Promise<{ status: number; body: unknown }> {
    const response = await fetchImpl(`${base}${path}`, {
      ...init,
      headers: apiHeaders(input.token, init?.headers),
    });
    return { status: response.status, body: await apiJson(response) };
  }
  async function find(): Promise<{ number: number; body: string } | null> {
    const query = `repo:${input.repository} is:issue "${SEEN_ISSUE_TITLE}" in:title`;
    const { status, body } = await call(`/search/issues?q=${encodeURIComponent(query)}`);
    if (status !== 200 || !body || typeof body !== 'object' || !('items' in body)) {
      throw new Error(`search seen issue HTTP ${status}: ${clipBody(body)}`);
    }
    const items = (body as { items?: unknown }).items;
    if (!Array.isArray(items)) {
      return null;
    }
    for (const item of items) {
      if (!item || typeof item !== 'object') {
        continue;
      }
      const row = item as { number?: unknown; title?: unknown; body?: unknown };
      if (row.title === SEEN_ISSUE_TITLE && typeof row.number === 'number') {
        return { number: row.number, body: typeof row.body === 'string' ? row.body : '' };
      }
    }
    return null;
  }
  return {
    async read() {
      const found = await find();
      return found ? parseSeenBody(found.body) : {};
    },
    async write(seen) {
      const body = formatSeenBody(pruneSeen(seen, nowMs()));
      const found = await find();
      if (!found) {
        const { status, body: created } = await call('/issues', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: SEEN_ISSUE_TITLE, body }),
        });
        if (status !== 201 && status !== 200) {
          throw new Error(`create seen issue HTTP ${status}: ${clipBody(created)}`);
        }
        return;
      }
      const { status, body: updated } = await call(`/issues/${found.number}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: SEEN_ISSUE_TITLE, body }),
      });
      if (status !== 200) {
        throw new Error(`update seen issue HTTP ${status}: ${clipBody(updated)}`);
      }
    },
  };
}

async function readLiveManifest(fetchImpl: FetchLike, nowMs: number, runId: string): Promise<unknown | null> {
  const url = publishedManifestUrl({ base: PAGES_MANIFEST_URL, nowMs, runId: `${runId}-${nowMs}` });
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) {
    return null;
  }
  return (await response.json()) as unknown;
}

function offlineRequestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') {
    return input;
  }
  if (input instanceof URL) {
    return input.href;
  }
  return input.url;
}

/**
 * Load path for CI. `node --experimental-strip-types scripts/watchdog.ts` with
 * WATCHDOG_SCENARIO=offline resolves this module graph, then decides on a
 * fixture manifest and an in-memory DMI offer for the same run. The result is
 * fresh, so nothing is fetched and no issue is opened or closed.
 * Schedule and workflow_dispatch never set this scenario.
 */
async function runOfflineWatchdog(): Promise<void> {
  const networkCalls: string[] = [];
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const target = offlineRequestUrl(input);
    networkCalls.push(target);
    throw new Error(`offline watchdog must not use the network: ${target}`);
  };
  const issueOps: string[] = [];
  try {
    const nowMs = Date.parse('2026-12-14T12:00:00.000Z');
    const modelRunAt = '2026-12-14T02:30:00.000Z';
    const manifest = {
      generatedAt: '2026-12-14T12:00:00.000Z',
      tiles: [{ id: 'r0c0', kind: 'wind' as const, model: 'harmonie_dini_sf', modelRunAt }],
    };
    const github: Github = {
      listOpenStale: async () => [],
      ensureLabel: async () => {
        issueOps.push('ensureLabel');
      },
      createIssue: async () => {
        issueOps.push('createIssue');
        throw new Error('offline watchdog must not open issues');
      },
      updateIssue: async () => {
        issueOps.push('updateIssue');
        throw new Error('offline watchdog must not update issues');
      },
      comment: async () => {
        issueOps.push('comment');
        throw new Error('offline watchdog must not comment on issues');
      },
      closeIssue: async () => {
        issueOps.push('closeIssue');
        throw new Error('offline watchdog must not close issues');
      },
    };
    const result = await runWatchdog({
      scenario: 'live',
      nowMs,
      runId: 'offline',
      clock: () => nowMs,
      log: (line) => console.log(line),
      github,
      seenStore: {
        async read() {
          return {};
        },
        async write() {
          issueOps.push('seen-write');
        },
      },
      readManifest: async () => manifest,
      readDmi: async () => [{ model: 'harmonie_dini_sf', modelRunAt, publishedAt: modelRunAt }],
      dispatch: async () => {
        throw new Error('offline watchdog must not dispatch a build');
      },
    });
    if (networkCalls.length > 0) {
      throw new Error(`offline watchdog called the network: ${networkCalls.join(', ')}`);
    }
    if (issueOps.length > 0) {
      throw new Error(`offline watchdog touched issues: ${issueOps.join(', ')}`);
    }
    if (result.action !== 'fresh' || result.issueNumber !== null) {
      throw new Error(`offline watchdog expected a fresh result, got ${JSON.stringify(result)}`);
    }
    console.log(JSON.stringify({ scenario: 'offline', loaded: true, ...result }));
  } finally {
    globalThis.fetch = previousFetch;
  }
}

async function main(): Promise<void> {
  if (process.env.WATCHDOG_SCENARIO === 'offline') {
    await runOfflineWatchdog();
    return;
  }
  const scenario = process.env.WATCHDOG_SCENARIO === 'stale-test' ? 'stale-test' : 'live';
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? '';
  const repository = process.env.GITHUB_REPOSITORY ?? 'jsnielsendk/sejl-sikkert-data';
  const runId = process.env.GITHUB_RUN_ID ?? 'local';
  if (token === '') {
    console.error('GITHUB_TOKEN is missing');
    process.exitCode = 1;
    return;
  }
  const github = createGithub({ token, repository });
  const seenStore = createSeenStore({ token, repository });
  const liveOffers: { current: DmiOffer[] } = { current: [] };
  let reads = 0;
  const result = await runWatchdog({
    scenario,
    nowMs: Date.now(),
    runId,
    clock: () => Date.now(),
    github,
    seenStore,
    readDmi: async (models, manifestRuns) => {
      const offers = await readCollectionOffers({
        models,
        manifestRuns,
        nowMs: Date.now(),
        http: defaultHttp,
        sleep: delay,
        log: (line) => console.log(line),
      });
      liveOffers.current = offers;
      return offers;
    },
    readManifest: async () => {
      reads += 1;
      const load = () => readLiveManifest(fetch, Date.now(), `${runId}-${reads}`);
      const first = await load();
      if (reads === 1) {
        return first;
      }
      // Pages can take a minute to show a deploy that just finished.
      let body = first;
      for (let attempt = 1; attempt < 6; attempt += 1) {
        const parsed = clocksFromManifest(body);
        let firstSeen: Record<string, string> = {};
        try {
          firstSeen = await seenStore.read();
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          console.log(`seen store read failed: ${message}`);
        }
        const age = decideWatchdogAge({
          nowMs: Date.now(),
          manifestPresent: parsed.present,
          modelRunAts: parsed.clocks,
          collections: collectionsFromManifest(body),
          offers: liveOffers.current,
          firstSeen,
        });
        if (!age.stale) {
          return body;
        }
        await sleep(20_000);
        body = await load();
      }
      return body;
    },
    dispatch: () =>
      dispatchBuild({
        token,
        repository,
        // Reached only when DMI has a newer run, or the manifest cannot be read.
        // The 1 hour cooldown still applies inside dispatchBuild.
        stale: true,
        log: (line) => console.log(line),
      }),
  });
  console.log(JSON.stringify(result));
}

const invoked = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (import.meta.url === invoked) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`watchdog failed: ${message}`);
    process.exitCode = 1;
  });
}
