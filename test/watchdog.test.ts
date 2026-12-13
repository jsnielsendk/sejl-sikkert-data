import { describe, expect, it } from 'vitest';

import { STALE_WARN_MS } from '../scripts/manifestFreshness';
import {
  buildDispatchRequest,
  chooseBuildRun,
  clocksFromManifest,
  decideWatchdogAge,
  dispatchBuild,
  formatAge,
  planStaleIssueOps,
  runWatchdog,
  selectWatchdogJob,
  STALE_ISSUE_TITLE,
  staleIssueBody,
  WATCHDOG_ALARM_MS,
  WATCHDOG_COOLDOWN_MS,
  WATCHDOG_FORCE_MS,
  type Github,
} from '../scripts/watchdog';

const NOW = Date.parse('2026-12-12T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;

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
  it('treats a model run older than six hours as stale and six hours as fresh', () => {
    const fresh = decideWatchdogAge({
      nowMs: NOW,
      manifestPresent: true,
      modelRunAts: [{ modelRunAt: at(STALE_WARN_MS), id: 'r0c2', kind: 'current' }],
    });
    expect(fresh.stale).toBe(false);
    expect(fresh.force).toBe(true);
    expect(fresh.ageMs).toBe(STALE_WARN_MS);

    const inside = decideWatchdogAge({
      nowMs: NOW,
      manifestPresent: true,
      modelRunAts: [{ modelRunAt: at(5 * HOUR), id: 'r1c0', kind: 'wind' }],
    });
    expect(inside.stale).toBe(false);
    expect(inside.force).toBe(true);

    const stale = decideWatchdogAge({
      nowMs: NOW,
      manifestPresent: true,
      modelRunAts: [{ modelRunAt: at(STALE_WARN_MS + 1), id: 'r0c2', kind: 'current' }],
    });
    expect(stale.stale).toBe(true);
    expect(stale.force).toBe(true);
    expect(stale.ageMs).toBe(STALE_WARN_MS + 1);
    expect(stale.oldest?.id).toBe('r0c2');
    expect(stale.reason).toContain('older than 6 hours');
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
    expect(mixed.stale).toBe(true);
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
  it('does not force a build when the oldest modelRunAt is 3h59', async () => {
    expect(WATCHDOG_FORCE_MS).toBe(4 * HOUR);
    expect(WATCHDOG_ALARM_MS).toBe(6 * HOUR);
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

  it('forces a build at 4h01 and does not open the pages-stale issue when DMI has no newer run', async () => {
    const ageMs = 4 * HOUR + 60 * 1000;
    const age = decideWatchdogAge({
      nowMs: NOW,
      manifestPresent: true,
      modelRunAts: [{ modelRunAt: at(ageMs), id: 'r0c2', kind: 'current' }],
    });
    expect(age.force).toBe(true);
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
    expect(posted).toBe(JSON.stringify(buildDispatchRequest()));
    expect(calls.some((call) => call.startsWith('POST'))).toBe(true);
    expect(result).toEqual({ action: 'forced', issueNumber: null });
    expect(issues).toEqual([]);
  });

  it('does not force at 4h01 while a successful watchdog-force is inside the 3 hour cooldown', async () => {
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
        tiles: [{ id: 'r0c2', kind: 'current', modelRunAt: at(4 * HOUR + 60 * 1000) }],
      }),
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
                      created_at: at(HOUR),
                      run_started_at: at(HOUR),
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

  it('opens the pages-stale issue when modelRunAt is 6h01', async () => {
    const age = decideWatchdogAge({
      nowMs: NOW,
      manifestPresent: true,
      modelRunAts: [{ modelRunAt: at(6 * HOUR + 60 * 1000), id: 'r0c2', kind: 'current' }],
    });
    expect(age.stale).toBe(true);
    expect(age.force).toBe(true);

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
        tiles: [{ id: 'r0c2', kind: 'current', modelRunAt: at(6 * HOUR + 60 * 1000) }],
      }),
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
    expect(issues[0]?.body).toContain('Pages-data er ældre end 6 timer.');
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
    expect(comments[0]).toContain('under 6 timer');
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
        comment: 'Lukket som dublet. Ét åbent issue med titlen Pages-data ældre end 6 t er nok.',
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

  it('starts nothing while a build is queued and starts when the last start is at least 3 hours ago', () => {
    expect(WATCHDOG_COOLDOWN_MS).toBe(3 * HOUR);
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

  it('cools down for 3 hours after the latest forced dispatch, not after scheduled runs', () => {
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
          startedAt: at(HOUR),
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
            startedAt: at(HOUR),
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

  it('dispatches when modelRunAt is stale and opens an issue only if it stays stale', async () => {
    const old = {
      generatedAt: at(8 * HOUR),
      tiles: [{ id: 'r0c2', kind: 'current', modelRunAt: at(8 * HOUR), reused: true }],
    };
    const fresh = {
      generatedAt: at(0),
      tiles: [{ id: 'r0c2', kind: 'current', modelRunAt: at(HOUR) }],
    };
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
        tiles: [{ id: 'r0c2', kind: 'current', modelRunAt: at(8 * HOUR) }],
      }),
      dispatch: async () => ({
        runId: '15',
        conclusion: 'cooldown',
        error: 'cooldown: seneste tvungne build-deploy run 15 startede for under 3 timer siden',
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
                  run_started_at: at(HOUR),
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
