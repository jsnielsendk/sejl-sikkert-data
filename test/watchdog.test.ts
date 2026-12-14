import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { WATCHDOG_PUBLISH_LAG_MS, WATCHDOG_RUN_AGE_MS } from '../src/config';
import {
  buildDispatchRequest,
  chooseBuildRun,
  chooseStacModel,
  clocksFromManifest,
  collectionsFromManifest,
  createGithub,
  createSeenStore,
  decideWatchdogAge,
  dispatchBuild,
  formatAge,
  formatSeenBody,
  parseSeenBody,
  planStaleIssueOps,
  publishedAtFromStac,
  readCollectionOffers,
  runWatchdog,
  selectWatchdogJob,
  SEEN_ISSUE_TITLE,
  STALE_ISSUE_TITLE,
  stacItemsUrl,
  staleIssueBody,
  WATCHDOG_COOLDOWN_MS,
  type DispatchResult,
  type DmiOffer,
  type Github,
} from '../scripts/watchdog';

const NOW = Date.parse('2026-12-12T12:00:00.000Z');
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

function at(ageMs: number): string {
  return new Date(NOW - ageMs).toISOString();
}

function githubFake(open: number[] = []): { github: Github; issues: { number: number; state: string; title: string; body: string }[]; comments: string[] } {
  const issues = open.map((number) => ({
    number,
    state: 'open',
    title: STALE_ISSUE_TITLE,
    body: 'old',
  }));
  const comments: string[] = [];
  let next = Math.max(0, ...open) + 1;
  const github: Github = {
    listOpenStale: async () => issues.filter((issue) => issue.state === 'open').map((issue) => issue.number),
    ensureLabel: async () => undefined,
    createIssue: async (title, body) => {
      const number = next;
      next += 1;
      issues.push({ number, state: 'open', title, body });
      return number;
    },
    updateIssue: async (number, title, body) => {
      const issue = issues.find((item) => item.number === number);
      expect(issue).toBeTruthy();
      if (issue) {
        issue.title = title;
        issue.body = body;
        issue.state = 'open';
      }
    },
    comment: async (_number, body) => {
      comments.push(body);
    },
    closeIssue: async (number) => {
      const issue = issues.find((item) => item.number === number);
      expect(issue).toBeTruthy();
      if (issue) {
        issue.state = 'closed';
      }
    },
  };
  return { github, issues, comments };
}

describe('watchdog age', () => {
  it('keeps a model run on DMI\'s newest instance fresh at 9.5 hours and alarms after 10 hours', () => {
    const same = decideWatchdogAge({
      nowMs: NOW,
      manifestPresent: true,
      modelRunAts: [{ modelRunAt: at(9.5 * HOUR), id: 'r0c2', kind: 'current', model: 'dkss_nsbs' }],
      offers: [{ model: 'dkss_nsbs', modelRunAt: at(9.5 * HOUR), publishedAt: at(9.5 * HOUR) }],
    });
    expect(same.stale).toBe(false);
    expect(same.force).toBe(false);
    expect(same.ageMs).toBe(9.5 * HOUR);
    expect(same.alarms).toEqual([]);

    const exact = decideWatchdogAge({
      nowMs: NOW,
      manifestPresent: true,
      modelRunAts: [{ modelRunAt: at(WATCHDOG_RUN_AGE_MS), id: 'r0c2', kind: 'current' }],
    });
    expect(exact.stale).toBe(false);
    expect(exact.force).toBe(false);
    expect(exact.ageMs).toBe(WATCHDOG_RUN_AGE_MS);

    const over = decideWatchdogAge({
      nowMs: NOW,
      manifestPresent: true,
      modelRunAts: [{ modelRunAt: at(WATCHDOG_RUN_AGE_MS + MINUTE), id: 'r0c2', kind: 'current', model: 'harmonie_dini_sf' }],
      offers: [{ model: 'harmonie_dini_sf', modelRunAt: at(WATCHDOG_RUN_AGE_MS + MINUTE), publishedAt: null }],
    });
    expect(over.stale).toBe(true);
    expect(over.force).toBe(false);
    expect(over.alarms).toContain('run-age');
    expect(over.oldest?.id).toBe('r0c2');
    expect(over.reason).toContain('alarm=b');
  });

  it('uses the oldest tile, including a reused one, and flags a missing or future clock', () => {
    const mixed = decideWatchdogAge({
      nowMs: NOW,
      manifestPresent: true,
      modelRunAts: [
        { modelRunAt: at(2 * HOUR), id: 'r0c0', kind: 'wind' },
        { modelRunAt: at(8 * HOUR), id: 'r0c2', kind: 'current', reused: true },
      ],
    });
    expect(mixed.stale).toBe(false);
    expect(mixed.force).toBe(false);
    expect(mixed.modelRunAt).toBe(at(8 * HOUR));
    expect(mixed.oldest?.kind).toBe('current');

    expect(
      decideWatchdogAge({ nowMs: NOW, manifestPresent: false, modelRunAts: [] }).stale,
    ).toBe(true);
    expect(
      decideWatchdogAge({
        nowMs: NOW,
        manifestPresent: true,
        modelRunAts: [{ modelRunAt: 'not-a-time' }],
      }).missing,
    ).toBe(true);
    const future = decideWatchdogAge({
      nowMs: NOW,
      manifestPresent: true,
      modelRunAts: [{ modelRunAt: new Date(NOW + HOUR).toISOString(), id: 'r0c2', kind: 'wind' }],
    });
    expect(future.stale).toBe(true);
    expect(future.ageMs).toBe(-HOUR);
  });

  it('reads tile clocks and falls back to modelRuns', () => {
    const tiles = clocksFromManifest({
      generatedAt: at(HOUR),
      tiles: [{ id: 'r0c2', kind: 'current', modelRunAt: at(7 * HOUR), reused: true }],
      modelRuns: [{ model: 'harmonie_dini_sf', modelRunAt: at(HOUR) }],
    });
    expect(tiles.present).toBe(true);
    expect(tiles.clocks).toEqual([
      { modelRunAt: at(7 * HOUR), id: 'r0c2', kind: 'current', reused: true },
    ]);
    const runsOnly = clocksFromManifest({
      generatedAt: at(HOUR),
      tiles: [],
      modelRuns: [{ model: 'dkss_nsbs', modelRunAt: at(9 * HOUR) }],
    });
    expect(runsOnly.clocks.map((clock) => clock.modelRunAt)).toEqual([at(9 * HOUR)]);
    expect(clocksFromManifest(null).present).toBe(false);
  });
});

describe('watchdog force and alarm thresholds', () => {
  it('does not force a build when the oldest modelRunAt is 3h59 and DMI has nothing newer', async () => {
    expect(WATCHDOG_PUBLISH_LAG_MS).toBe(HOUR);
    expect(WATCHDOG_RUN_AGE_MS).toBe(10 * HOUR);
    const age = decideWatchdogAge({
      nowMs: NOW,
      manifestPresent: true,
      modelRunAts: [{ modelRunAt: at(3 * HOUR + 59 * 60 * 1000), id: 'r0c2', kind: 'current' }],
    });
    expect(age.force).toBe(false);
    expect(age.stale).toBe(false);

    const { github, issues } = githubFake();
    let dispatched = false;
    const result = await runWatchdog({
      scenario: 'live',
      nowMs: NOW,
      runId: 'watch-359',
      clock: () => NOW,
      log: () => undefined,
      github,
      readManifest: async () => ({
        generatedAt: at(HOUR),
        tiles: [{ id: 'r0c2', kind: 'current', modelRunAt: at(3 * HOUR + 59 * 60 * 1000) }],
      }),
      dispatch: async () => {
        dispatched = true;
        return { runId: '1', conclusion: 'success', error: null };
      },
    });
    expect(result).toEqual({ action: 'fresh', issueNumber: null });
    expect(dispatched).toBe(false);
    expect(issues).toEqual([]);
  });

  it('does not force a build at 4h01 when DMI has no newer run', async () => {
    const ageMs = 4 * HOUR + 60 * 1000;
    const age = decideWatchdogAge({
      nowMs: NOW,
      manifestPresent: true,
      modelRunAts: [{ modelRunAt: at(ageMs), id: 'r0c2', kind: 'current', model: 'dkss_nsbs' }],
      offers: [{ model: 'dkss_nsbs', modelRunAt: at(ageMs), publishedAt: at(ageMs) }],
    });
    expect(age.force).toBe(false);
    expect(age.stale).toBe(false);

    const calls: string[] = [];
    let posted = '';
    let lists = 0;
    const { github, issues } = githubFake();
    const result = await runWatchdog({
      scenario: 'live',
      nowMs: NOW,
      runId: 'watch-401',
      clock: () => NOW,
      log: () => undefined,
      github,
      readManifest: async () => ({
        generatedAt: at(0),
        tiles: [{ id: 'r0c2', kind: 'current', modelRunAt: at(ageMs) }],
      }),
      dispatch: () =>
        dispatchBuild({
          token: 'token',
          repository: 'jsnielsendk/sejl-sikkert-data',
          stale: true,
          nowMs: () => NOW,
          pollMs: 1_000,
          waitMs: 5_000,
          log: () => undefined,
          sleepImpl: async () => undefined,
          fetchImpl: (url, init) => {
            const href = String(url);
            calls.push(`${init?.method ?? 'GET'} ${href}`);
            if ((init?.method ?? 'GET') === 'POST') {
              posted = String(init?.body ?? '');
              return Promise.resolve(new Response(null, { status: 204 }));
            }
            if (href.endsWith('/runs?per_page=10')) {
              lists += 1;
              const runs =
                lists === 1
                  ? [
                      {
                        id: 11,
                        status: 'completed',
                        conclusion: 'success',
                        created_at: at(0.5 * HOUR),
                        run_started_at: at(0.5 * HOUR),
                        event: 'schedule',
                      },
                      {
                        id: 8,
                        status: 'completed',
                        conclusion: 'success',
                        created_at: at(WATCHDOG_COOLDOWN_MS),
                        run_started_at: at(WATCHDOG_COOLDOWN_MS),
                        event: 'workflow_dispatch',
                        display_title: 'watchdog-force',
                      },
                    ]
                  : [
                      {
                        id: 99,
                        status: 'completed',
                        conclusion: 'success',
                        created_at: new Date(NOW).toISOString(),
                        run_started_at: new Date(NOW).toISOString(),
                        event: 'workflow_dispatch',
                        display_title: 'watchdog-force',
                      },
                    ];
              return Promise.resolve(new Response(JSON.stringify({ workflow_runs: runs }), { status: 200 }));
            }
            if (href.endsWith('/actions/runs/99')) {
              return Promise.resolve(
                new Response(JSON.stringify({ status: 'completed', conclusion: 'success' }), { status: 200 }),
              );
            }
            return Promise.resolve(new Response('no', { status: 500 }));
          },
        }),
    });
    expect(posted).toBe('');
    expect(calls.some((call) => call.startsWith('POST'))).toBe(false);
    expect(result).toEqual({ action: 'fresh', issueNumber: null });
    expect(issues).toEqual([]);
  });

  it('does not dispatch a newer DMI run while a successful watchdog-force is inside the 1 hour cooldown', async () => {
    const calls: string[] = [];
    const { github, issues } = githubFake();
    const result = await runWatchdog({
      scenario: 'live',
      nowMs: NOW,
      runId: 'watch-401-cd',
      clock: () => NOW,
      log: () => undefined,
      github,
      readManifest: async () => ({
        generatedAt: at(0),
        tiles: [{ id: 'r0c2', kind: 'current', model: 'dkss_nsbs', modelRunAt: at(6 * HOUR) }],
      }),
      readDmi: async () => [
        { model: 'dkss_nsbs', modelRunAt: at(2 * HOUR), publishedAt: at(59 * MINUTE) },
      ],
      dispatch: () =>
        dispatchBuild({
          token: 'token',
          repository: 'jsnielsendk/sejl-sikkert-data',
          stale: true,
          nowMs: () => NOW,
          log: () => undefined,
          sleepImpl: async () => undefined,
          fetchImpl: (url, init) => {
            calls.push(`${init?.method ?? 'GET'} ${String(url)}`);
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  workflow_runs: [
                    {
                      id: 11,
                      status: 'completed',
                      conclusion: 'success',
                      created_at: at(0.5 * HOUR),
                      run_started_at: at(0.5 * HOUR),
                      event: 'schedule',
                    },
                    {
                      id: 15,
                      status: 'completed',
                      conclusion: 'success',
                      created_at: at(59 * MINUTE),
                      run_started_at: at(59 * MINUTE),
                      event: 'workflow_dispatch',
                      display_title: 'watchdog-force',
                    },
                  ],
                }),
                { status: 200 },
              ),
            );
          },
        }),
    });
    expect(result).toEqual({ action: 'cooldown', issueNumber: null });
    expect(calls.some((call) => call.startsWith('POST'))).toBe(false);
    expect(issues).toEqual([]);
  });

  it('opens the pages-stale issue when a newer run was published 61 minutes ago', async () => {
    const held = decideWatchdogAge({
      nowMs: NOW,
      manifestPresent: true,
      modelRunAts: [{ modelRunAt: at(6 * HOUR + MINUTE), id: 'r0c2', kind: 'current', model: 'dkss_nsbs' }],
      offers: [{ model: 'dkss_nsbs', modelRunAt: at(6 * HOUR + MINUTE), publishedAt: at(6 * HOUR + MINUTE) }],
    });
    expect(held.stale).toBe(false);
    expect(held.force).toBe(false);

    const age = decideWatchdogAge({
      nowMs: NOW,
      manifestPresent: true,
      modelRunAts: [{ modelRunAt: at(6 * HOUR), id: 'r0c2', kind: 'current', model: 'dkss_nsbs' }],
      offers: [{ model: 'dkss_nsbs', modelRunAt: at(2 * HOUR), publishedAt: at(61 * MINUTE) }],
    });
    expect(age.stale).toBe(true);
    expect(age.force).toBe(true);
    expect(age.alarms).toContain('publish-lag');

    const { github, issues } = githubFake();
    let dispatched = false;
    const result = await runWatchdog({
      scenario: 'live',
      nowMs: NOW,
      runId: 'watch-601',
      clock: () => NOW,
      log: () => undefined,
      github,
      readManifest: async () => ({
        generatedAt: at(0),
        tiles: [{ id: 'r0c2', kind: 'current', model: 'dkss_nsbs', modelRunAt: at(6 * HOUR) }],
      }),
      readDmi: async () => [
        { model: 'dkss_nsbs', modelRunAt: at(2 * HOUR), publishedAt: at(61 * MINUTE) },
      ],
      dispatch: async () => {
        dispatched = true;
        return { runId: '61', conclusion: 'success', error: null };
      },
    });
    expect(dispatched).toBe(true);
    expect(result.action).toBe('alarm');
    expect(issues).toHaveLength(1);
    expect(issues[0]?.title).toBe(STALE_ISSUE_TITLE);
    expect(issues[0]?.state).toBe('open');
    expect(issues[0]?.body).toContain('Pages-data er ikke friske.');
    expect(issues[0]?.body).toContain('Seneste run-id: 61');
  });

  it('closes the pages-stale issue when the data is fresh again', async () => {
    const { github, issues, comments } = githubFake([3]);
    let dispatched = false;
    const result = await runWatchdog({
      scenario: 'live',
      nowMs: NOW,
      runId: 'watch-fresh',
      clock: () => NOW,
      log: () => undefined,
      github,
      readManifest: async () => ({
        generatedAt: at(0),
        tiles: [{ id: 'r0c2', kind: 'current', modelRunAt: at(HOUR) }],
      }),
      dispatch: async () => {
        dispatched = true;
        return { runId: '1', conclusion: 'success', error: null };
      },
    });
    expect(result).toEqual({ action: 'fresh', issueNumber: null });
    expect(dispatched).toBe(false);
    expect(issues.find((issue) => issue.number === 3)?.state).toBe('closed');
    expect(comments[0]).toContain('følger igen DMI');
  });
});

describe('published clock on 13 Dec', () => {
  const modelRunAt = '2026-12-13T12:00:00.000Z';
  const generatedAt = '2026-12-13T16:12:34.518Z';
  const bakedAgeMs = 15_154_518;
  const forceStarted = '2026-12-13T15:53:18Z';
  const evening = Date.parse('2026-12-13T21:30:00.000Z');

  function publishedManifest(): Record<string, unknown> {
    return {
      generatedAt,
      tiles: [
        { id: 'r0c0', kind: 'wind', modelRunAt, ageMs: bakedAgeMs },
        { id: 'r0c2', kind: 'current', modelRunAt, ageMs: bakedAgeMs },
      ],
      modelRuns: [
        { kind: 'wind', model: 'harmonie_dini_sf', modelRunAt },
        { kind: 'current', model: 'dkss_nsbs', modelRunAt },
      ],
    };
  }

  function forceRun(id: number, startedAt: string): Record<string, unknown> {
    return {
      id,
      status: 'completed',
      conclusion: 'success',
      created_at: startedAt,
      run_started_at: startedAt,
      event: 'workflow_dispatch',
      display_title: 'watchdog-force',
    };
  }

  function watch(input: { nowMs: number; runs: Record<string, unknown>[]; offers?: DmiOffer[] }) {
    let posted = '';
    let lists = 0;
    const dispatch = () =>
      dispatchBuild({
        token: 'token',
        repository: 'jsnielsendk/sejl-sikkert-data',
        stale: true,
        nowMs: () => input.nowMs,
        pollMs: 1_000,
        waitMs: 5_000,
        log: () => undefined,
        sleepImpl: async () => undefined,
        fetchImpl: (url, init) => {
          const href = String(url);
          if ((init?.method ?? 'GET') === 'POST') {
            posted = String(init?.body ?? '');
            return Promise.resolve(new Response(null, { status: 204 }));
          }
          if (href.endsWith('/runs?per_page=10')) {
            lists += 1;
            const payload =
              lists === 1
                ? input.runs
                : [forceRun(99, new Date(input.nowMs).toISOString()), ...input.runs];
            return Promise.resolve(new Response(JSON.stringify({ workflow_runs: payload }), { status: 200 }));
          }
          if (href.endsWith('/actions/runs/99')) {
            return Promise.resolve(
              new Response(JSON.stringify({ status: 'completed', conclusion: 'success' }), { status: 200 }),
            );
          }
          return Promise.resolve(new Response('no', { status: 500 }));
        },
      });
    return {
      posted: () => posted,
      run: (github: Github) =>
        runWatchdog({
          scenario: 'live',
          nowMs: input.nowMs,
          runId: 'watch-13dec',
          clock: () => input.nowMs,
          log: () => undefined,
          github,
          readManifest: async () => publishedManifest(),
          readDmi: input.offers ? async () => input.offers ?? [] : undefined,
          dispatch,
        }),
    };
  }

  it('ages modelRunAt from now and ignores the age baked into the manifest', () => {
    const parsed = clocksFromManifest(publishedManifest());
    expect(parsed.present).toBe(true);
    expect(parsed.clocks.map((clock) => clock.modelRunAt)).toEqual([modelRunAt, modelRunAt]);
    const age = decideWatchdogAge({
      nowMs: evening,
      manifestPresent: parsed.present,
      modelRunAts: parsed.clocks,
      collections: collectionsFromManifest(publishedManifest()),
      offers: [
        { model: 'harmonie_dini_sf', modelRunAt, publishedAt: modelRunAt },
        { model: 'dkss_nsbs', modelRunAt, publishedAt: modelRunAt },
      ],
    });
    expect(age.modelRunAt).toBe(modelRunAt);
    expect(age.ageMs).toBe(evening - Date.parse(modelRunAt));
    expect(age.ageMs).not.toBe(bakedAgeMs);
    expect(age.ageMs).toBe(9.5 * HOUR);
    expect(age.ageMs).toBeLessThan(WATCHDOG_RUN_AGE_MS);
    expect(age.force).toBe(false);
    expect(age.stale).toBe(false);
  });

  it('stops cooling down the 15:53Z force by 21:30Z and still blocks a slot 16 minutes later', () => {
    const forced = {
      id: 49130502249,
      status: 'completed',
      event: 'workflow_dispatch' as const,
      force: true,
      conclusion: 'success' as const,
      createdAt: forceStarted,
      startedAt: forceStarted,
    };
    const scheduled = {
      id: 49121571159,
      status: 'completed',
      event: 'schedule' as const,
      force: false,
      conclusion: 'success' as const,
      createdAt: '2026-12-13T14:28:02Z',
      startedAt: '2026-12-13T14:28:02Z',
    };
    expect(evening - Date.parse(forceStarted)).toBeGreaterThan(WATCHDOG_COOLDOWN_MS);
    expect(chooseBuildRun({ stale: true, nowMs: evening, runs: [scheduled, forced] })).toEqual({
      action: 'start',
      runId: null,
    });

    const during = Date.parse('2026-12-13T16:30:00.000Z');
    expect(during - Date.parse(forceStarted)).toBeLessThan(WATCHDOG_COOLDOWN_MS);
    expect(chooseBuildRun({ stale: true, nowMs: during, runs: [forced] })).toEqual({
      action: 'cooldown',
      runId: 49130502249,
    });

    const slot = Date.parse('2026-12-13T21:07:00.000Z');
    const backup = Date.parse('2026-12-13T21:23:00.000Z');
    expect(backup - slot).toBe(16 * MINUTE);
    expect(backup - slot).toBeLessThan(WATCHDOG_COOLDOWN_MS);
    expect(
      chooseBuildRun({
        stale: true,
        nowMs: backup,
        runs: [
          {
            id: 50,
            status: 'completed',
            event: 'workflow_dispatch',
            force: true,
            conclusion: 'success',
            createdAt: new Date(slot).toISOString(),
            startedAt: new Date(slot).toISOString(),
          },
        ],
      }),
    ).toEqual({ action: 'cooldown', runId: 50 });
  });

  it('does not alarm or force when 12:00Z is still DMI\'s newest run at 21:30Z', async () => {
    const sameRun = [
      { model: 'harmonie_dini_sf', modelRunAt, publishedAt: modelRunAt },
      { model: 'dkss_nsbs', modelRunAt, publishedAt: modelRunAt },
    ];
    const probe = watch({
      nowMs: evening,
      offers: sameRun,
      runs: [
        forceRun(49130502249, forceStarted),
        {
          id: 49121571159,
          status: 'completed',
          conclusion: 'success',
          created_at: '2026-12-13T14:28:02Z',
          run_started_at: '2026-12-13T14:28:02Z',
          event: 'schedule',
          display_title: 'build-deploy',
        },
      ],
    });
    const { github, issues } = githubFake();
    const result = await probe.run(github);
    expect(probe.posted()).toBe('');
    expect(result).toEqual({ action: 'fresh', issueNumber: null });
    expect(issues).toEqual([]);
  });

  it('opens the pages-stale issue during cooldown once a newer run has been published for 61 minutes', async () => {
    const now = Date.parse('2026-12-13T18:20:00.000Z');
    const started = '2026-12-13T17:50:00Z';
    expect(now - Date.parse(modelRunAt)).toBeLessThan(WATCHDOG_RUN_AGE_MS);
    expect(now - Date.parse(started)).toBeLessThan(WATCHDOG_COOLDOWN_MS);
    const probe = watch({
      nowMs: now,
      runs: [forceRun(15, started)],
      offers: [
        {
          model: 'harmonie_dini_sf',
          modelRunAt: '2026-12-13T15:00:00.000Z',
          publishedAt: new Date(now - 61 * MINUTE).toISOString(),
        },
        { model: 'dkss_nsbs', modelRunAt, publishedAt: modelRunAt },
      ],
    });
    const { github, issues } = githubFake();
    const result = await probe.run(github);
    expect(probe.posted()).toBe('');
    expect(result).toEqual({ action: 'alarm', issueNumber: 1 });
    expect(issues[0]?.state).toBe('open');
    expect(issues[0]?.body).toContain('Seneste run-id: 15');
    expect(issues[0]?.body).toContain('under 1 time');
  });

  it('does not force at 4.2 hours when DMI has nothing newer and does not open the pages-stale issue', async () => {
    const now = Date.parse('2026-12-13T16:13:04.599Z');
    const age = decideWatchdogAge({
      nowMs: now,
      manifestPresent: true,
      modelRunAts: [{ modelRunAt, id: 'r0c2', kind: 'current' }],
    });
    expect(age.ageMs).toBe(now - Date.parse(modelRunAt));
    expect(age.ageMs).toBeLessThan(WATCHDOG_RUN_AGE_MS);
    expect(age.force).toBe(false);
    expect(age.stale).toBe(false);
    const probe = watch({
      nowMs: now,
      offers: [
        { model: 'harmonie_dini_sf', modelRunAt, publishedAt: modelRunAt },
        { model: 'dkss_nsbs', modelRunAt, publishedAt: modelRunAt },
      ],
      runs: [forceRun(8, '2026-12-13T12:00:00Z')],
    });
    const { github, issues } = githubFake();
    const result = await probe.run(github);
    expect(probe.posted()).toBe('');
    expect(result).toEqual({ action: 'fresh', issueNumber: null });
    expect(issues).toEqual([]);
  });
});

function workflowRun(input: { id: number; ageMs: number; event: string; title?: string }): Record<string, unknown> {
  return {
    id: input.id,
    status: 'completed',
    conclusion: 'success',
    created_at: at(input.ageMs),
    run_started_at: at(input.ageMs),
    event: input.event,
    ...(input.title ? { display_title: input.title } : {}),
  };
}

function listingDispatch(runs: Record<string, unknown>[]): {
  run: () => Promise<DispatchResult>;
  posted: () => string;
} {
  let posted = '';
  let lists = 0;
  const run = () =>
    dispatchBuild({
      token: 'token',
      repository: 'jsnielsendk/sejl-sikkert-data',
      stale: true,
      nowMs: () => NOW,
      pollMs: 1_000,
      waitMs: 5_000,
      log: () => undefined,
      sleepImpl: async () => undefined,
      fetchImpl: (url, init) => {
        const href = String(url);
        if ((init?.method ?? 'GET') === 'POST') {
          posted = String(init?.body ?? '');
          return Promise.resolve(new Response(null, { status: 204 }));
        }
        if (href.endsWith('/runs?per_page=10')) {
          lists += 1;
          const body =
            lists === 1
              ? runs
              : [
                  {
                    id: 99,
                    status: 'completed',
                    conclusion: 'success',
                    created_at: new Date(NOW).toISOString(),
                    run_started_at: new Date(NOW).toISOString(),
                    event: 'workflow_dispatch',
                    display_title: 'watchdog-force',
                  },
                ];
          return Promise.resolve(new Response(JSON.stringify({ workflow_runs: body }), { status: 200 }));
        }
        if (href.endsWith('/actions/runs/99')) {
          return Promise.resolve(
            new Response(JSON.stringify({ status: 'completed', conclusion: 'success' }), { status: 200 }),
          );
        }
        return Promise.resolve(new Response('no', { status: 500 }));
      },
    });
  return { run, posted: () => posted };
}

async function expectUntrustedClock(body: unknown): Promise<void> {
  expect(WATCHDOG_COOLDOWN_MS).toBe(HOUR);
  expect(59 * MINUTE).toBeLessThan(WATCHDOG_COOLDOWN_MS);
  expect(61 * MINUTE).toBeGreaterThan(WATCHDOG_COOLDOWN_MS);

  const parsed = clocksFromManifest(body);
  expect(parsed.present).toBe(true);
  const age = decideWatchdogAge({
    nowMs: NOW,
    manifestPresent: parsed.present,
    modelRunAts: parsed.clocks,
  });
  expect(age.force).toBe(true);
  expect(age.stale).toBe(true);

  const forcedAt = (ageMs: number) => ({
    id: 15,
    status: 'completed',
    event: 'workflow_dispatch' as const,
    force: true,
    conclusion: 'success' as const,
    createdAt: at(ageMs),
    startedAt: at(ageMs),
  });
  const scheduledAt = (ageMs: number) => ({
    id: 11,
    status: 'completed',
    event: 'schedule' as const,
    force: false,
    conclusion: 'success' as const,
    createdAt: at(ageMs),
    startedAt: at(ageMs),
  });
  expect(
    chooseBuildRun({ stale: age.force, nowMs: NOW, runs: [scheduledAt(2 * HOUR), forcedAt(59 * MINUTE)] }),
  ).toEqual({ action: 'cooldown', runId: 15 });
  expect(
    chooseBuildRun({ stale: age.force, nowMs: NOW, runs: [scheduledAt(10 * MINUTE), forcedAt(61 * MINUTE)] }),
  ).toEqual({ action: 'start', runId: null });

  const idle = listingDispatch([]);
  const opened = githubFake();
  const openedResult = await runWatchdog({
    scenario: 'live',
    nowMs: NOW,
    runId: 'watch-bad',
    clock: () => NOW,
    log: () => undefined,
    github: opened.github,
    readManifest: async () => body,
    dispatch: idle.run,
  });
  expect(idle.posted()).toBe(JSON.stringify(buildDispatchRequest()));
  expect(openedResult).toEqual({ action: 'alarm', issueNumber: 1 });
  expect(opened.issues[0]?.state).toBe('open');
  expect(opened.issues[0]?.title).toBe(STALE_ISSUE_TITLE);
  expect(opened.issues[0]?.body).toContain('Seneste run-id: 99');

  const cooled = listingDispatch([
    workflowRun({ id: 11, ageMs: 2 * HOUR, event: 'schedule' }),
    workflowRun({ id: 15, ageMs: 59 * MINUTE, event: 'workflow_dispatch', title: 'watchdog-force' }),
  ]);
  const during = githubFake();
  const duringResult = await runWatchdog({
    scenario: 'live',
    nowMs: NOW,
    runId: 'watch-bad-59',
    clock: () => NOW,
    log: () => undefined,
    github: during.github,
    readManifest: async () => body,
    dispatch: cooled.run,
  });
  expect(cooled.posted()).toBe('');
  expect(duringResult).toEqual({ action: 'alarm', issueNumber: 1 });
  expect(during.issues[0]?.state).toBe('open');
  expect(during.issues[0]?.body).toContain('Seneste run-id: 15');
  expect(during.issues[0]?.body).toContain('under 1 time');

  const later = listingDispatch([
    workflowRun({ id: 11, ageMs: 10 * MINUTE, event: 'schedule' }),
    workflowRun({ id: 15, ageMs: 61 * MINUTE, event: 'workflow_dispatch', title: 'watchdog-force' }),
  ]);
  const after = githubFake();
  const afterResult = await runWatchdog({
    scenario: 'live',
    nowMs: NOW,
    runId: 'watch-bad-61',
    clock: () => NOW,
    log: () => undefined,
    github: after.github,
    readManifest: async () => body,
    dispatch: later.run,
  });
  expect(later.posted()).toBe(JSON.stringify(buildDispatchRequest()));
  expect(afterResult).toEqual({ action: 'alarm', issueNumber: 1 });
  expect(after.issues[0]?.state).toBe('open');
  expect(after.issues[0]?.body).toContain('Seneste run-id: 99');
  expect(after.issues[0]?.body).not.toContain('under 1 time');
}

describe('untrusted published modelRunAt', () => {
  it('forces a build and opens the alarm when modelRunAt is missing, cooling down at 59 min but not at 61 min', async () => {
    const body = {
      generatedAt: at(0),
      tiles: [{ id: 'r0c2', kind: 'current' }],
    };
    const parsed = clocksFromManifest(body);
    expect(parsed.clocks).toEqual([]);
    const age = decideWatchdogAge({
      nowMs: NOW,
      manifestPresent: parsed.present,
      modelRunAts: parsed.clocks,
    });
    expect(age.missing).toBe(true);
    expect(age.ageMs).toBeNull();
    expect(age.force).toBe(true);
    expect(age.stale).toBe(true);
    await expectUntrustedClock(body);
  });

  it('forces a build and opens the alarm when modelRunAt is unparseable, cooling down at 59 min but not at 61 min', async () => {
    const body = {
      generatedAt: at(0),
      tiles: [{ id: 'r0c2', kind: 'current', modelRunAt: 'not-a-time' }],
    };
    const parsed = clocksFromManifest(body);
    expect(parsed.clocks).toEqual([
      { modelRunAt: 'not-a-time', id: 'r0c2', kind: 'current', reused: false },
    ]);
    const age = decideWatchdogAge({
      nowMs: NOW,
      manifestPresent: parsed.present,
      modelRunAts: parsed.clocks,
    });
    expect(Number.isNaN(Date.parse('not-a-time'))).toBe(true);
    expect(age.missing).toBe(true);
    expect(age.ageMs).toBeNull();
    expect(age.force).toBe(true);
    expect(age.stale).toBe(true);
    await expectUntrustedClock(body);
  });

  it('forces a build and opens the alarm when modelRunAt is in the future, cooling down at 59 min but not at 61 min', async () => {
    const modelRunAt = new Date(NOW + MINUTE).toISOString();
    const body = {
      generatedAt: at(0),
      tiles: [{ id: 'r0c2', kind: 'wind', modelRunAt }],
    };
    const parsed = clocksFromManifest(body);
    expect(parsed.clocks.map((clock) => clock.modelRunAt)).toEqual([modelRunAt]);
    const age = decideWatchdogAge({
      nowMs: NOW,
      manifestPresent: parsed.present,
      modelRunAts: parsed.clocks,
    });
    expect(age.missing).toBe(false);
    expect(age.ageMs).toBe(-MINUTE);
    expect(age.ageMs).toBeLessThan(0);
    expect(age.force).toBe(true);
    expect(age.stale).toBe(true);
    await expectUntrustedClock(body);
  });
});

describe('watchdog actions', () => {
  it('plans one open issue and closes it when the data is fresh again', () => {
    expect(
      planStaleIssueOps({ stale: true, openNumbers: [], body: 'body', closeComment: 'close' }),
    ).toEqual([{ op: 'create', title: STALE_ISSUE_TITLE, body: 'body' }]);
    expect(
      planStaleIssueOps({ stale: true, openNumbers: [8, 3], body: 'next', closeComment: 'close' }),
    ).toEqual([
      { op: 'update', number: 3, title: STALE_ISSUE_TITLE, body: 'next' },
      {
        op: 'close',
        number: 8,
        comment: `Lukket som dublet. Ét åbent issue med titlen ${STALE_ISSUE_TITLE} er nok.`,
      },
    ]);
    expect(
      planStaleIssueOps({ stale: false, openNumbers: [3], body: '', closeComment: 'frisk' }),
    ).toEqual([{ op: 'close', number: 3, comment: 'frisk' }]);
    expect(formatAge(90 * 60 * 1000)).toBe('1.5 t (5400000 ms)');
    expect(staleIssueBody({
      ageMs: 7 * HOUR,
      modelRunAt: at(7 * HOUR),
      tileId: 'r0c2',
      kind: 'current',
      runId: '55',
      error: 'stadig gammel',
      checkedAt: '2026-12-12T12:00:00.000Z',
    })).toContain('Seneste run-id: 55');
  });

  it('starts nothing while a build is queued and starts when the last start is at least 1 hour ago', () => {
    expect(WATCHDOG_COOLDOWN_MS).toBe(HOUR);
    expect(
      chooseBuildRun({
        stale: true,
        nowMs: NOW,
        runs: [
          {
            id: 4,
            status: 'completed',
            event: 'workflow_dispatch',
            force: true,
            conclusion: 'success',
            createdAt: at(WATCHDOG_COOLDOWN_MS),
            startedAt: at(WATCHDOG_COOLDOWN_MS),
          },
        ],
      }).action,
    ).toBe('start');
    expect(
      chooseBuildRun({
        stale: true,
        nowMs: NOW,
        runs: [
          { id: 4, status: 'completed', createdAt: at(2 * HOUR) },
          { id: 9, status: 'in_progress', createdAt: at(10 * 60 * 1000) },
        ],
      }),
    ).toEqual({ action: 'watch', runId: 9 });
    expect(chooseBuildRun({ stale: false, nowMs: NOW, runs: [] })).toEqual({ action: 'none', runId: null });
  });

  it('cools down for 1 hour after the latest forced dispatch, not after scheduled runs', () => {
    const cooled = chooseBuildRun({
      stale: true,
      nowMs: NOW,
      runs: [
        {
          id: 2,
          status: 'completed',
          event: 'workflow_dispatch',
          force: true,
          conclusion: 'success',
          createdAt: at(4 * HOUR),
          startedAt: at(30 * MINUTE),
        },
      ],
    });
    expect(cooled).toEqual({ action: 'cooldown', runId: 2 });
    const byCreated = chooseBuildRun({
      stale: true,
      nowMs: NOW,
      runs: [
        {
          id: 1,
          status: 'completed',
          event: 'workflow_dispatch',
          force: true,
          conclusion: 'success',
          createdAt: at(HOUR),
          startedAt: at(4 * HOUR),
        },
      ],
    });
    expect(byCreated.action).toBe('start');
    const justInside = chooseBuildRun({
      stale: true,
      nowMs: NOW,
      runs: [
        {
          id: 8,
          status: 'completed',
          event: 'workflow_dispatch',
          force: true,
          conclusion: 'success',
          createdAt: new Date(NOW - WATCHDOG_COOLDOWN_MS + 1).toISOString(),
        },
      ],
    });
    expect(justInside.action).toBe('cooldown');

    const scheduled = [0.5, 2, 3.5, 5].map((hours, index) => ({
      id: index + 1,
      status: 'completed',
      event: 'schedule',
      createdAt: at(hours * HOUR),
      startedAt: at(hours * HOUR),
    }));
    expect(chooseBuildRun({ stale: true, nowMs: NOW, runs: scheduled })).toEqual({
      action: 'start',
      runId: null,
    });
    expect(
      chooseBuildRun({
        stale: true,
        nowMs: NOW,
        runs: [
          ...scheduled,
          {
            id: 90,
            status: 'completed',
            event: 'workflow_dispatch',
            force: true,
            conclusion: 'success',
            createdAt: at(HOUR),
            startedAt: at(30 * MINUTE),
          },
        ],
      }),
    ).toEqual({ action: 'cooldown', runId: 90 });
    expect(
      chooseBuildRun({
        stale: true,
        nowMs: NOW,
        runs: [
          ...scheduled,
          {
            id: 91,
            status: 'completed',
            event: 'workflow_dispatch',
            force: true,
            conclusion: 'failure',
            createdAt: at(0.5 * HOUR),
            startedAt: at(0.5 * HOUR),
          },
        ],
      }).action,
    ).toBe('start');
  });

  it('dispatches build-deploy only against main', () => {
    expect(buildDispatchRequest()).toEqual({ ref: 'main', inputs: { force: 'true' } });
    expect(JSON.stringify(buildDispatchRequest())).not.toContain('github.sha');
  });

  it('runs stale-test only for workflow_dispatch and live on the schedule', () => {
    expect(selectWatchdogJob({ eventName: 'workflow_dispatch', scenario: 'stale-test' })).toBe('stale-test');
    expect(selectWatchdogJob({ eventName: 'schedule', scenario: 'stale-test' })).toBe('live');
    expect(selectWatchdogJob({ eventName: 'schedule' })).toBe('live');
    expect(selectWatchdogJob({ eventName: 'workflow_dispatch', scenario: 'live' })).toBe('live');
    expect(selectWatchdogJob({ eventName: 'pull_request', scenario: 'stale-test' })).toBe('none');
  });

  it('does not dispatch when the manifest is fresh and closes an open alarm', async () => {
    const { github, issues } = githubFake([12]);
    const dispatched: string[] = [];
    const result = await runWatchdog({
      scenario: 'live',
      nowMs: NOW,
      runId: 'watch-1',
      clock: () => NOW,
      log: () => undefined,
      github,
      readManifest: async () => ({
        generatedAt: at(HOUR),
        tiles: [{ id: 'r0c2', kind: 'current', modelRunAt: at(2 * HOUR) }],
      }),
      dispatch: async () => {
        dispatched.push('dispatch');
        return { runId: '1', conclusion: 'success', error: null };
      },
    });
    expect(result.action).toBe('fresh');
    expect(dispatched).toEqual([]);
    expect(issues.find((issue) => issue.number === 12)?.state).toBe('closed');
  });

  it('dispatches when DMI has a newer run and opens an issue only if Pages stays behind', async () => {
    const newer = at(2 * HOUR);
    const old = {
      generatedAt: at(8 * HOUR),
      tiles: [{ id: 'r0c2', kind: 'current', model: 'dkss_nsbs', modelRunAt: at(8 * HOUR), reused: true }],
    };
    const fresh = {
      generatedAt: at(0),
      tiles: [{ id: 'r0c2', kind: 'current', model: 'dkss_nsbs', modelRunAt: newer }],
    };
    const offers: DmiOffer[] = [
      { model: 'dkss_nsbs', modelRunAt: newer, publishedAt: at(61 * MINUTE) },
    ];
    const recovered = githubFake();
    let reads = 0;
    const recoveredResult = await runWatchdog({
      scenario: 'live',
      nowMs: NOW,
      runId: 'watch-2',
      clock: () => NOW,
      log: () => undefined,
      github: recovered.github,
      readManifest: async () => {
        reads += 1;
        return reads === 1 ? old : fresh;
      },
      readDmi: async () => offers,
      dispatch: async () => ({ runId: '77', conclusion: 'success', error: null }),
    });
    expect(recoveredResult.action).toBe('recovered');
    expect(recovered.issues).toEqual([]);

    const alarm = githubFake();
    const alarmResult = await runWatchdog({
      scenario: 'live',
      nowMs: NOW,
      runId: 'watch-3',
      clock: () => NOW,
      log: () => undefined,
      github: alarm.github,
      readManifest: async () => old,
      readDmi: async () => offers,
      dispatch: async () => ({
        runId: '88',
        conclusion: 'failure',
        error: 'build-deploy run 88 fejlede (failure)',
      }),
    });
    expect(alarmResult.action).toBe('alarm');
    expect(alarm.issues).toHaveLength(1);
    expect(alarm.issues[0]?.title).toBe(STALE_ISSUE_TITLE);
    expect(alarm.issues[0]?.state).toBe('open');
    expect(alarm.issues[0]?.body).toContain('Seneste run-id: 88');
    expect(alarm.issues[0]?.body).toContain('build-deploy run 88 fejlede (failure)');
    expect(alarm.issues[0]?.body).toContain('current/r0c2');
  });

  it('updates the open alarm during cooldown without treating the data as fresh', async () => {
    const { github, issues } = githubFake([3]);
    const result = await runWatchdog({
      scenario: 'live',
      nowMs: NOW,
      runId: 'watch-cd',
      clock: () => NOW,
      log: () => undefined,
      github,
      readManifest: async () => ({
        generatedAt: at(8 * HOUR),
        tiles: [{ id: 'r0c2', kind: 'current', model: 'dkss_nsbs', modelRunAt: at(8 * HOUR) }],
      }),
      readDmi: async () => [
        { model: 'dkss_nsbs', modelRunAt: at(2 * HOUR), publishedAt: at(61 * MINUTE) },
      ],
      dispatch: async () => ({
        runId: '15',
        conclusion: 'cooldown',
        error: 'cooldown: seneste tvungne build-deploy run 15 startede for under 1 time siden',
      }),
    });
    expect(result.action).toBe('alarm');
    const issue = issues.find((item) => item.number === 3);
    expect(issue?.state).toBe('open');
    expect(issue?.body).toContain('cooldown');
    expect(issue?.body).toContain('Seneste run-id: 15');
  });

  it('does not post a new dispatch while the latest build is inside the cooldown', async () => {
    const calls: string[] = [];
    const now = NOW;
    const result = await dispatchBuild({
      token: 'token',
      repository: 'jsnielsendk/sejl-sikkert-data',
      stale: true,
      nowMs: () => now,
      log: () => undefined,
      sleepImpl: async () => undefined,
      fetchImpl: (url, init) => {
        calls.push(`${init?.method ?? 'GET'} ${String(url)}`);
        return Promise.resolve(
          new Response(
            JSON.stringify({
              workflow_runs: [
                {
                  id: 11,
                  status: 'completed',
                  conclusion: 'success',
                  created_at: at(0.5 * HOUR),
                  run_started_at: at(0.5 * HOUR),
                  event: 'schedule',
                },
                {
                  id: 15,
                  status: 'completed',
                  conclusion: 'success',
                  created_at: at(4 * HOUR),
                  run_started_at: at(30 * MINUTE),
                  event: 'workflow_dispatch',
                  display_title: 'watchdog-force',
                },
              ],
            }),
            { status: 200 },
          ),
        );
      },
    });
    expect(result.conclusion).toBe('cooldown');
    expect(result.runId).toBe('15');
    expect(calls.some((call) => call.startsWith('POST'))).toBe(false);
  });

  it('posts workflow_dispatch with ref main when the cooldown has passed', async () => {
    let posted = '';
    let lists = 0;
    const now = NOW;
    const result = await dispatchBuild({
      token: 'token',
      repository: 'jsnielsendk/sejl-sikkert-data',
      stale: true,
      nowMs: () => now,
      pollMs: 1_000,
      waitMs: 5_000,
      log: () => undefined,
      sleepImpl: async () => undefined,
      fetchImpl: (url, init) => {
        const href = String(url);
        if ((init?.method ?? 'GET') === 'POST') {
          posted = String(init?.body ?? '');
          return Promise.resolve(new Response(null, { status: 204 }));
        }
        if (href.endsWith('/runs?per_page=10')) {
          lists += 1;
          const runs =
            lists === 1
              ? [
                  {
                    id: 11,
                    status: 'completed',
                    conclusion: 'success',
                    created_at: at(0.5 * HOUR),
                    run_started_at: at(0.5 * HOUR),
                    event: 'schedule',
                  },
                  {
                    id: 13,
                    status: 'completed',
                    conclusion: 'failure',
                    created_at: at(0.5 * HOUR),
                    run_started_at: at(0.5 * HOUR),
                    event: 'workflow_dispatch',
                    display_title: 'watchdog-force',
                  },
                  {
                    id: 14,
                    status: 'completed',
                    conclusion: 'success',
                    created_at: at(0.25 * HOUR),
                    run_started_at: at(0.25 * HOUR),
                    event: 'workflow_dispatch',
                    display_title: 'build-deploy',
                  },
                  {
                    id: 12,
                    status: 'completed',
                    conclusion: 'success',
                    created_at: at(2 * HOUR),
                    run_started_at: at(2 * HOUR),
                    event: 'schedule',
                  },
                  {
                    id: 4,
                    status: 'completed',
                    conclusion: 'success',
                    created_at: at(5 * HOUR),
                    run_started_at: at(4 * HOUR),
                    event: 'schedule',
                  },
                ]
              : [
                  {
                    id: 4,
                    status: 'completed',
                    conclusion: 'success',
                    created_at: at(5 * HOUR),
                    run_started_at: at(4 * HOUR),
                    event: 'schedule',
                  },
                  {
                    id: 99,
                    status: 'completed',
                    conclusion: 'success',
                    created_at: new Date(now).toISOString(),
                    run_started_at: new Date(now).toISOString(),
                    event: 'workflow_dispatch',
                  },
                ];
          return Promise.resolve(new Response(JSON.stringify({ workflow_runs: runs }), { status: 200 }));
        }
        if (href.endsWith('/actions/runs/99')) {
          return Promise.resolve(
            new Response(JSON.stringify({ status: 'completed', conclusion: 'success' }), { status: 200 }),
          );
        }
        return Promise.resolve(new Response('no', { status: 500 }));
      },
    });
    expect(posted).toBe(JSON.stringify(buildDispatchRequest()));
    expect(result).toEqual({ runId: '99', conclusion: 'success', error: null });
  });

  it('opens the alarm issue in the forced scenario and closes the one it created', async () => {
    const { github, issues, comments } = githubFake();
    let dispatched = false;
    const result = await runWatchdog({
      scenario: 'stale-test',
      nowMs: NOW,
      runId: 'proof-9',
      log: () => undefined,
      github,
      dispatch: async () => {
        dispatched = true;
        return { runId: null, conclusion: null, error: null };
      },
    });
    expect(dispatched).toBe(false);
    expect(result).toEqual({ action: 'stale-test-closed', issueNumber: 1 });
    expect(issues[0]?.title).toBe(STALE_ISSUE_TITLE);
    expect(issues[0]?.state).toBe('closed');
    expect(issues[0]?.body).toContain('Seneste run-id: proof-9');
    expect(issues[0]?.body).toContain('tvunget testscenario');
    expect(comments[0]).toContain('tvunget testscenario');
  });

  it('watches an in-progress build instead of dispatching another', async () => {
    const calls: string[] = [];
    const result = await dispatchBuild({
      token: 'token',
      repository: 'jsnielsendk/sejl-sikkert-data',
      stale: true,
      nowMs: () => 0,
      pollMs: 1_000,
      waitMs: 5_000,
      log: () => undefined,
      sleepImpl: async () => undefined,
      fetchImpl: (url, init) => {
        const href = String(url);
        calls.push(`${init?.method ?? 'GET'} ${href}`);
        if (href.endsWith('/runs?per_page=10')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                workflow_runs: [
                  {
                    id: 42,
                    status: 'queued',
                    conclusion: null,
                    created_at: '2026-12-12T11:00:00Z',
                    event: 'schedule',
                  },
                ],
              }),
              { status: 200 },
            ),
          );
        }
        if (href.endsWith('/actions/runs/42')) {
          return Promise.resolve(
            new Response(JSON.stringify({ status: 'completed', conclusion: 'success' }), { status: 200 }),
          );
        }
        return Promise.resolve(new Response('no', { status: 500 }));
      },
    });
    expect(result).toEqual({ runId: '42', conclusion: 'success', error: null });
    expect(calls.some((call) => call.startsWith('POST'))).toBe(false);
  });
});

function instanceId(iso: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})/.exec(iso);
  if (!match) {
    throw new Error(iso);
  }
  return `${match[1]}T${match[2]}${match[3]}${match[4]}Z`;
}

describe('DMI run freshness (D1-AC-98)', () => {
  const models = ['harmonie_dini_sf', 'dkss_nsbs', 'dkss_idw'] as const;

  it('does not alarm when every manifest collection is on the newest run at 9.5 hours', async () => {
    const run = at(9.5 * HOUR);
    const manifest = {
      generatedAt: at(0),
      tiles: [{ id: 'r0c0', kind: 'wind', model: 'harmonie_dini_sf', modelRunAt: run }],
      modelRuns: models.map((model) => ({ model, modelRunAt: run })),
    };
    const offers: DmiOffer[] = models.map((model) => ({ model, modelRunAt: run, publishedAt: run }));
    const age = decideWatchdogAge({
      nowMs: NOW,
      manifestPresent: true,
      modelRunAts: clocksFromManifest(manifest).clocks,
      collections: collectionsFromManifest(manifest),
      offers,
    });
    expect(collectionsFromManifest(manifest).map((item) => item.model)).toEqual([...models].sort());
    expect(age.stale).toBe(false);
    expect(age.force).toBe(false);
    expect(age.ageMs).toBe(9.5 * HOUR);

    let dmiReads = 0;
    let dispatched = false;
    const { github, issues } = githubFake();
    const result = await runWatchdog({
      scenario: 'live',
      nowMs: NOW,
      runId: 'watch-95',
      clock: () => NOW,
      log: () => undefined,
      github,
      readManifest: async () => manifest,
      readDmi: async (asked) => {
        dmiReads += 1;
        expect([...asked].sort()).toEqual([...models].sort());
        return offers;
      },
      dispatch: async () => {
        dispatched = true;
        return { runId: '1', conclusion: 'success', error: null };
      },
    });
    expect(dmiReads).toBe(1);
    expect(dispatched).toBe(false);
    expect(result).toEqual({ action: 'fresh', issueNumber: null });
    expect(issues).toEqual([]);
  });

  it('forces and does not alarm when the newer run was published 59 minutes ago', async () => {
    const age = decideWatchdogAge({
      nowMs: NOW,
      manifestPresent: true,
      modelRunAts: [{ modelRunAt: at(6 * HOUR), model: 'dkss_nsbs', id: 'r0c2', kind: 'current' }],
      offers: [{ model: 'dkss_nsbs', modelRunAt: at(HOUR), publishedAt: at(59 * MINUTE) }],
    });
    expect(age.force).toBe(true);
    expect(age.stale).toBe(false);
    expect(age.alarms).toEqual([]);

    let dispatched = false;
    const { github, issues } = githubFake();
    const result = await runWatchdog({
      scenario: 'live',
      nowMs: NOW,
      runId: 'watch-59',
      clock: () => NOW,
      log: () => undefined,
      github,
      readManifest: async () => ({
        generatedAt: at(0),
        tiles: [{ id: 'r0c2', kind: 'current', model: 'dkss_nsbs', modelRunAt: at(6 * HOUR) }],
      }),
      readDmi: async () => [{ model: 'dkss_nsbs', modelRunAt: at(HOUR), publishedAt: at(59 * MINUTE) }],
      dispatch: async () => {
        dispatched = true;
        return { runId: '59', conclusion: 'success', error: null };
      },
    });
    expect(dispatched).toBe(true);
    expect(result).toEqual({ action: 'forced', issueNumber: null });
    expect(issues).toEqual([]);
  });

  it('alarms when a model run is 10 hours 1 minute old and DMI has nothing newer', async () => {
    const run = at(WATCHDOG_RUN_AGE_MS + MINUTE);
    const age = decideWatchdogAge({
      nowMs: NOW,
      manifestPresent: true,
      modelRunAts: [{ modelRunAt: run, model: 'harmonie_dini_sf', id: 'r0c0', kind: 'wind' }],
      offers: [{ model: 'harmonie_dini_sf', modelRunAt: run, publishedAt: run }],
    });
    expect(age.stale).toBe(true);
    expect(age.force).toBe(false);
    expect(age.alarms).toEqual(['run-age']);

    let dispatched = false;
    const { github, issues } = githubFake();
    const result = await runWatchdog({
      scenario: 'live',
      nowMs: NOW,
      runId: 'watch-10h',
      clock: () => NOW,
      log: () => undefined,
      github,
      readManifest: async () => ({
        generatedAt: at(0),
        tiles: [{ id: 'r0c0', kind: 'wind', model: 'harmonie_dini_sf', modelRunAt: run }],
      }),
      readDmi: async () => [{ model: 'harmonie_dini_sf', modelRunAt: run, publishedAt: run }],
      dispatch: async () => {
        dispatched = true;
        return { runId: '10', conclusion: 'success', error: null };
      },
    });
    expect(dispatched).toBe(false);
    expect(result).toEqual({ action: 'alarm', issueNumber: 1 });
    expect(issues[0]?.state).toBe('open');
    expect(issues[0]?.body).toContain('alarm=b');
    expect(issues[0]?.body).toContain('Seneste run-id: watch-10h');
  });

  it('reads the 1 hour and 10 hour limits from config', () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const source = readFileSync(path.join(root, 'scripts', 'watchdog.ts'), 'utf8');
    const config = readFileSync(path.join(root, 'src', 'config.ts'), 'utf8');
    expect(config).toContain('export const WATCHDOG_PUBLISH_LAG_MS = 60 * 60 * 1000');
    expect(config).toContain('export const WATCHDOG_RUN_AGE_MS = 10 * 60 * 60 * 1000');
    expect(source).toContain('WATCHDOG_PUBLISH_LAG_MS');
    expect(source).toContain('WATCHDOG_RUN_AGE_MS');
    expect(source).not.toContain('10 * 60 * 60 * 1000');
    expect(source).not.toContain('6 * 60 * 60 * 1000');
    expect(WATCHDOG_PUBLISH_LAG_MS).toBe(HOUR);
    expect(WATCHDOG_RUN_AGE_MS).toBe(10 * HOUR);

    const behind = {
      nowMs: NOW,
      manifestPresent: true,
      modelRunAts: [{ modelRunAt: at(6 * HOUR), model: 'dkss_nsbs', id: 'r0c2', kind: 'current' as const }],
      offers: [{ model: 'dkss_nsbs', modelRunAt: at(HOUR), publishedAt: at(59 * MINUTE) }],
    };
    expect(decideWatchdogAge(behind).stale).toBe(false);
    expect(decideWatchdogAge({ ...behind, publishLagMs: WATCHDOG_PUBLISH_LAG_MS }).stale).toBe(false);
    expect(decideWatchdogAge({ ...behind, publishLagMs: 30 * MINUTE }).stale).toBe(true);

    const current = {
      nowMs: NOW,
      manifestPresent: true,
      modelRunAts: [{ modelRunAt: at(9.5 * HOUR), model: 'harmonie_dini_sf' }],
      offers: [{ model: 'harmonie_dini_sf', modelRunAt: at(9.5 * HOUR), publishedAt: at(9.5 * HOUR) }],
    };
    expect(decideWatchdogAge(current).stale).toBe(false);
    expect(decideWatchdogAge({ ...current, runAgeMs: WATCHDOG_RUN_AGE_MS }).stale).toBe(false);
    expect(decideWatchdogAge({ ...current, runAgeMs: 9 * HOUR }).stale).toBe(true);
  });

  it('uses the first time a run was seen when the publication time is missing or invalid', () => {
    const lines: string[] = [];
    const log = (line: string) => lines.push(line);
    const dmiRun = at(HOUR);
    const cases = [null, 'not-a-time', new Date(NOW + HOUR).toISOString()];
    for (const publishedAt of cases) {
      lines.length = 0;
      const age = decideWatchdogAge({
        nowMs: NOW,
        manifestPresent: true,
        modelRunAts: [{ modelRunAt: at(6 * HOUR), model: 'dkss_idw', id: 'r1c1', kind: 'current' }],
        offers: [{ model: 'dkss_idw', modelRunAt: dmiRun, publishedAt }],
        firstSeen: {},
        log,
      });
      expect(age.force).toBe(true);
      expect(age.stale).toBe(false);
      expect(age.seenUpdates).toEqual([{ model: 'dkss_idw', modelRunAt: dmiRun, at: new Date(NOW).toISOString() }]);
      expect(lines.some((line) => line.startsWith('publish time missing'))).toBe(true);
    }

    const remembered = decideWatchdogAge({
      nowMs: NOW,
      manifestPresent: true,
      modelRunAts: [{ modelRunAt: at(6 * HOUR), model: 'dkss_idw' }],
      offers: [{ model: 'dkss_idw', modelRunAt: dmiRun, publishedAt: null }],
      firstSeen: { [`dkss_idw|${dmiRun}`]: at(61 * MINUTE) },
      log,
    });
    expect(remembered.stale).toBe(true);
    expect(remembered.force).toBe(true);
    expect(remembered.alarms).toContain('publish-lag');
    expect(remembered.seenUpdates).toEqual([]);

    const exact = decideWatchdogAge({
      nowMs: NOW,
      manifestPresent: true,
      modelRunAts: [{ modelRunAt: at(6 * HOUR), model: 'dkss_idw' }],
      offers: [{ model: 'dkss_idw', modelRunAt: dmiRun, publishedAt: '' }],
      firstSeen: { [`dkss_idw|${dmiRun}`]: at(WATCHDOG_PUBLISH_LAG_MS) },
    });
    expect(exact.force).toBe(true);
    expect(exact.stale).toBe(false);
  });

  it('asks DMI once per collection and at most once for STAC', async () => {
    const calls: string[] = [];
    const offers = await readCollectionOffers({
      models: [...models],
      manifestRuns: [
        { model: 'harmonie_dini_sf', modelRunAt: at(6 * HOUR) },
        { model: 'dkss_nsbs', modelRunAt: at(3 * HOUR) },
        { model: 'dkss_idw', modelRunAt: at(3 * HOUR) },
      ],
      nowMs: NOW,
      pauseMs: 0,
      sleep: async () => undefined,
      log: () => undefined,
      http: async (url) => {
        calls.push(url);
        if (url.includes('/instances')) {
          const iso = url.includes('harmonie') ? at(HOUR) : at(3 * HOUR);
          return {
            status: 200,
            body: new TextEncoder().encode(JSON.stringify({ instances: [{ id: instanceId(iso) }] })),
            headers: { get: () => null },
          };
        }
        return {
          status: 200,
          body: new TextEncoder().encode(
            JSON.stringify({ features: [{ properties: { created: at(59 * MINUTE) } }] }),
          ),
          headers: { get: () => null },
        };
      },
    });
    expect(calls.filter((url) => url.includes('/instances'))).toHaveLength(3);
    expect(calls.filter((url) => url.includes('/forecastdata/'))).toHaveLength(1);
    const stac = calls.find((url) => url.includes('/forecastdata/')) ?? '';
    expect(stac).toBe(stacItemsUrl('harmonie_dini_sf', at(HOUR)));
    expect(stac).toContain('limit=1');
    expect(stac).toContain('sortorder=datetime,DESC');
    expect(offers.find((offer) => offer.model === 'harmonie_dini_sf')?.publishedAt).toBe(at(59 * MINUTE));
    expect(offers.find((offer) => offer.model === 'dkss_idw')?.publishedAt).toBeNull();
    expect(chooseStacModel(
      [
        { model: 'dkss_nsbs', modelRunAt: at(4 * HOUR) },
        { model: 'harmonie_dini_sf', modelRunAt: at(8 * HOUR) },
      ],
      new Map([
        ['dkss_nsbs', at(HOUR)],
        ['harmonie_dini_sf', at(HOUR)],
      ]),
    )).toBe('harmonie_dini_sf');

    const currentCalls: string[] = [];
    await readCollectionOffers({
      models: ['dkss_nsbs'],
      manifestRuns: [{ model: 'dkss_nsbs', modelRunAt: at(3 * HOUR) }],
      nowMs: NOW,
      pauseMs: 0,
      sleep: async () => undefined,
      log: () => undefined,
      http: async (url) => {
        currentCalls.push(url);
        return {
          status: 200,
          body: new TextEncoder().encode(JSON.stringify({ instances: [{ id: instanceId(at(3 * HOUR)) }] })),
          headers: { get: () => null },
        };
      },
    });
    expect(currentCalls.every((url) => url.includes('/instances'))).toBe(true);

    expect(publishedAtFromStac({ features: [] }, NOW)).toBeNull();
    expect(publishedAtFromStac({ features: [{ properties: { created: 'not-a-time' } }] }, NOW)).toBeNull();
    expect(publishedAtFromStac({ features: [{ properties: { created: new Date(NOW + MINUTE).toISOString() } }] }, NOW)).toBeNull();
  });

  it('logs one alarm from a forced delay and one 429 retry', async () => {
    const lines: string[] = [];
    const write = (line: string) => {
      lines.push(line);
      process.stdout.write(`WATCHDOG_EVIDENCE ${line}\n`);
    };
    const age = decideWatchdogAge({
      nowMs: NOW,
      manifestPresent: true,
      modelRunAts: [{ modelRunAt: at(6 * HOUR), model: 'harmonie_dini_sf', id: 'r0c0', kind: 'wind' }],
      offers: [{ model: 'harmonie_dini_sf', modelRunAt: at(HOUR), publishedAt: at(61 * MINUTE) }],
      log: write,
    });
    write(`alarm ${age.reason}`);
    expect(age.stale).toBe(true);
    expect(age.alarms).toContain('publish-lag');
    expect(lines.some((line) => line.includes('alarm=a'))).toBe(true);

    const waited: number[] = [];
    let instanceAttempts = 0;
    await readCollectionOffers({
      models: ['harmonie_dini_sf'],
      manifestRuns: [{ model: 'harmonie_dini_sf', modelRunAt: at(6 * HOUR) }],
      nowMs: NOW,
      pauseMs: 0,
      sleep: async (ms) => {
        waited.push(ms);
      },
      log: write,
      http: async (url) => {
        if (url.includes('/instances')) {
          instanceAttempts += 1;
          if (instanceAttempts === 1) {
            return {
              status: 429,
              body: new Uint8Array(),
              headers: { get: (name) => (name.toLowerCase() === 'retry-after' ? '30' : null) },
            };
          }
          return {
            status: 200,
            body: new TextEncoder().encode(JSON.stringify({ instances: [{ id: instanceId(at(HOUR)) }] })),
            headers: { get: () => null },
          };
        }
        return {
          status: 200,
          body: new TextEncoder().encode(
            JSON.stringify({ features: [{ properties: { created: at(61 * MINUTE) } }] }),
          ),
          headers: { get: () => null },
        };
      },
    });
    expect(waited).toContain(30_000);
    expect(lines.some((line) => line.includes('status=429') && line.includes('retryInMs=30000'))).toBe(true);
  });

  it('keeps the previous 6 hour issue title closeable and stores a missing publish time', async () => {
    const github = createGithub({
      token: 'token',
      repository: 'jsnielsendk/sejl-sikkert-data',
      fetchImpl: async () =>
        Promise.resolve(
          new Response(
            JSON.stringify([
              { number: 4, title: 'Pages-data ældre end 6 t' },
              { number: 5, title: STALE_ISSUE_TITLE },
              { number: 6, title: SEEN_ISSUE_TITLE },
            ]),
            { status: 200 },
          ),
        ),
    });
    expect(await github.listOpenStale()).toEqual([4, 5]);

    const seen = { 'dkss_idw|2026-12-12T11:00:00.000Z': at(30 * MINUTE) };
    expect(parseSeenBody(formatSeenBody(seen))).toEqual(seen);
    expect(parseSeenBody('ingen json')).toEqual({});

    let posted = '';
    const store = createSeenStore({
      token: 'token',
      repository: 'jsnielsendk/sejl-sikkert-data',
      nowMs: () => NOW,
      fetchImpl: async (url, init) => {
        const href = String(url);
        if ((init?.method ?? 'GET') === 'POST') {
          posted = String(init?.body ?? '');
          return Promise.resolve(new Response(JSON.stringify({ number: 9 }), { status: 201 }));
        }
        if (href.includes('/search/issues')) {
          return Promise.resolve(new Response(JSON.stringify({ items: [] }), { status: 200 }));
        }
        return Promise.resolve(new Response('no', { status: 500 }));
      },
    });
    await store.write({
      ...seen,
      'old|run': at(49 * HOUR),
    });
    const created = JSON.parse(posted) as { title: string; body: string; labels?: string[] };
    expect(created.title).toBe(SEEN_ISSUE_TITLE);
    expect(created.labels).toBeUndefined();
    expect(posted).not.toContain('pages-stale');
    expect(parseSeenBody(created.body)).toEqual(seen);
  });
});
