/**
 * Hourly Pages watchdog.
 * Reads the published manifest. When the oldest modelRunAt is older than four
 * hours, or the manifest is missing, starts build-deploy with GITHUB_TOKEN.
 * The pages-stale issue opens only when that clock is older than six hours.
 * After that attempt, one open issue tracks data that is still too old.
 * Cloudflare Cron replaces this workflow once Jacob's account exists.
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { PAGES_MANIFEST_URL } from '../src/config.ts';
import { STALE_WARN_MS, WATCHDOG_FORCE_MS, publishedManifestUrl } from './manifestFreshness.ts';

export { WATCHDOG_FORCE_MS };

export const STALE_ISSUE_TITLE = 'Pages-data ældre end 6 t';

export const STALE_LABEL = 'pages-stale';

/** Pages-stale opens only when the oldest modelRunAt is older than this. Exactly six hours stays closed. */
export const WATCHDOG_ALARM_MS = STALE_WARN_MS;

/** Do not force another build-deploy until this long after the previous successful force. */
export const WATCHDOG_COOLDOWN_MS = 3 * 60 * 60 * 1000;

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

export type WatchdogAge = {
  /** Older than WATCHDOG_ALARM_MS (6 h). Opens or keeps the pages-stale issue. */
  stale: boolean;
  /** Older than WATCHDOG_FORCE_MS (4 h), or the clock is missing or in the future. Starts build-deploy. */
  force: boolean;
  missing: boolean;
  ageMs: number | null;
  modelRunAt: string | null;
  oldest: ModelClock | null;
  reason: string;
};

export type ManifestClock = {
  modelRunAt: string;
  id?: string;
  kind?: string;
  reused?: boolean;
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
    clocks.push({
      modelRunAt: row.modelRunAt,
      id: typeof row.id === 'string' ? row.id : undefined,
      kind: row.kind === 'wind' || row.kind === 'current' ? row.kind : undefined,
      reused: row.reused === true,
    });
  }
  return { present: true, generatedAt, clocks };
}

/**
 * The watched clock is the oldest tile modelRunAt. The app rejects Pages when
 * any used tile's modelRunAt is older than 12 hours, so one reused tile counts.
 * Exactly four hours does not force a build. Exactly six hours does not open
 * the pages-stale issue. A missing manifest or an unreadable clock forces a
 * build and counts as stale.
 */
export function decideWatchdogAge(input: {
  nowMs: number;
  manifestPresent: boolean;
  modelRunAts: readonly ManifestClock[];
  staleMs?: number;
  forceMs?: number;
}): WatchdogAge {
  const staleMs = input.staleMs ?? WATCHDOG_ALARM_MS;
  const forceMs = input.forceMs ?? WATCHDOG_FORCE_MS;
  if (!input.manifestPresent) {
    return {
      stale: true,
      force: true,
      missing: true,
      ageMs: null,
      modelRunAt: null,
      oldest: null,
      reason: 'manifest missing',
    };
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
  if (clocks.length === 0) {
    return {
      stale: true,
      force: true,
      missing: true,
      ageMs: null,
      modelRunAt: null,
      oldest: null,
      reason: 'modelRunAt missing',
    };
  }
  const future = clocks.find((clock) => clock.ageMs < 0);
  if (future) {
    return {
      stale: true,
      force: true,
      missing: false,
      ageMs: future.ageMs,
      modelRunAt: future.modelRunAt,
      oldest: future,
      reason: `modelRunAt is in the future modelRunAt=${future.modelRunAt}`,
    };
  }
  const oldest = clocks.reduce((left, right) => (left.ageMs >= right.ageMs ? left : right));
  const stale = oldest.ageMs > staleMs;
  const force = stale || oldest.ageMs > forceMs;
  let reason: string;
  if (stale) {
    reason = `modelRunAt older than 6 hours ageMs=${oldest.ageMs} modelRunAt=${oldest.modelRunAt}`;
  } else if (force) {
    reason = `modelRunAt older than 4 hours ageMs=${oldest.ageMs} modelRunAt=${oldest.modelRunAt}`;
  } else {
    reason = `modelRunAt within 4 hours ageMs=${oldest.ageMs} modelRunAt=${oldest.modelRunAt}`;
  }
  return {
    stale,
    force,
    missing: false,
    ageMs: oldest.ageMs,
    modelRunAt: oldest.modelRunAt,
    oldest,
    reason,
  };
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
    'Pages-data er ældre end 6 timer.',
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
  return `Pages-data er igen under 6 timer. Alder: ${formatAge(input.ageMs)}. modelRunAt: ${input.modelRunAt ?? 'mangler'}.`;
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
      comment: 'Lukket som dublet. Ét åbent issue med titlen Pages-data ældre end 6 t er nok.',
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
 * `stale` means a build is due: the oldest modelRunAt is older than
 * WATCHDOG_FORCE_MS, or the manifest is missing. It is not the 6 h alarm.
 * A clock inside four hours starts nothing. A failed build does not keep the cooldown.
 * A successful force still counts when DMI has not published a newer model run.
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

export async function runWatchdog(input: {
  scenario: 'live' | 'stale-test';
  nowMs: number;
  runId: string;
  log?: (line: string) => void;
  clock?: () => number;
  readManifest?: () => Promise<unknown | null>;
  dispatch?: () => Promise<DispatchResult>;
  github: Github;
}): Promise<WatchdogResult> {
  const log = input.log ?? ((line: string) => console.log(line));
  const clock = input.clock ?? (() => input.nowMs);
  const github = input.github;

  if (input.scenario === 'stale-test') {
    const modelRunAt = new Date(input.nowMs - WATCHDOG_ALARM_MS - 60 * 60 * 1000).toISOString();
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
  const age = decideWatchdogAge({
    nowMs: clock(),
    manifestPresent: first.present,
    modelRunAts: first.clocks,
  });
  log(age.reason);
  if (!age.force) {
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

  log('watchdog attempt: dispatch build-deploy');
  let attempt: DispatchResult;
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
  const after = decideWatchdogAge({
    nowMs: clock(),
    manifestPresent: second.present,
    modelRunAts: second.clocks,
  });
  log(`after attempt: ${after.reason}`);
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
    // A 4 h force that still has no newer DMI run stays under the 6 h alarm.
    return {
      action: attempt.conclusion === 'cooldown' ? 'cooldown' : 'forced',
      issueNumber: null,
    };
  }
  const errorText = after.missing
    ? `manifest mangler efter watchdog-forsøget. ${attempt.error ?? ''}`.trim()
    : [
        `modelRunAt er stadig ældre end 6 t efter build-deploy run ${attempt.runId ?? 'ingen'} (${attempt.conclusion ?? 'ukendt'})`,
        attempt.error ?? '',
      ]
        .filter((part) => part !== '')
        .join('. ');
  const where = tileOf(after);
  const body = staleIssueBody({
    ageMs: after.ageMs,
    modelRunAt: after.modelRunAt,
    tileId: where.tileId,
    kind: where.kind,
    runId: attempt.runId ?? input.runId,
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
        if (row.title !== STALE_ISSUE_TITLE) {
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
          description: 'Publiceret Pages-modelRunAt er ældre end 6 timer.',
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
      error: `cooldown: seneste tvungne build-deploy run ${choice.runId} startede for under 3 timer siden`,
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

async function readLiveManifest(fetchImpl: FetchLike, nowMs: number, runId: string): Promise<unknown | null> {
  const url = publishedManifestUrl({ base: PAGES_MANIFEST_URL, nowMs, runId: `${runId}-${nowMs}` });
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) {
    return null;
  }
  return (await response.json()) as unknown;
}

async function main(): Promise<void> {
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
  let reads = 0;
  const result = await runWatchdog({
    scenario,
    nowMs: Date.now(),
    runId,
    clock: () => Date.now(),
    github,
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
        const age = decideWatchdogAge({
          nowMs: Date.now(),
          manifestPresent: parsed.present,
          modelRunAts: parsed.clocks,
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
        // runWatchdog only reaches this once the 4 h force threshold is crossed.
        // The 3 h cooldown still applies inside dispatchBuild.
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
