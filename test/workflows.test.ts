import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function workflow(name: string): string {
  return readFileSync(path.join(root, '.github', 'workflows', name), 'utf8');
}

describe('GitHub workflows', () => {
  it('builds and deploys Pages on the 3-hour schedule without cancelling a run', () => {
    const text = workflow('build-deploy.yml');
    expect(text).toContain("cron: '47 */3 * * *'");
    expect(text).toContain("cron: '17 1-23/3 * * *'");
    expect(text).toContain('scripts/buildDecision.ts');
    expect(text).toContain('trigger/build.txt');
    expect(text).toContain("&& github.sha || 'main'");
    expect(text).toContain('force_429_tiles:');
    expect(text).toContain('FORCE_DMI_429_TILES:');
    expect(text).toContain('pages-data-proof');
    expect(text).toContain("needs.build.outputs.proof != 'true'");
    expect(text).toContain("github.event.inputs.force != 'true'");
    expect(text).toContain('force:');
    expect(readFileSync(path.join(root, 'scripts', 'buildDecision.ts'), 'utf8')).toContain(
      'GITHUB_RUN_ID',
    );
    expect(text).toContain("steps.freshness.outputs.skip != 'true'");
    expect(text).toContain("needs.build.result == 'success' && needs.build.outputs.skip != 'true'");
    expect(text).not.toContain('continue-on-error');
    expect(text).toContain('workflow_dispatch:');
    expect(text).toMatch(/permissions:[\s\S]*contents: read/);
    expect(text).toContain('pages: write');
    expect(text).toContain('id-token: write');
    const jobsAt = text.indexOf('\njobs:');
    const buildJobAt = text.indexOf('\n  build:');
    const deployAt = text.indexOf('\n  deploy:');
    const closeJobAt = text.indexOf('\n  close-issue:');
    expect(text.slice(0, jobsAt)).not.toContain('pages-data');
    expect(text.slice(buildJobAt, deployAt)).toContain("'pages-data'");
    expect(text.slice(buildJobAt, deployAt)).toContain('queue: max');
    expect(text.slice(deployAt, closeJobAt)).toContain('group: pages-data');
    expect(text.slice(deployAt, closeJobAt)).toContain('queue: max');
    const actionlint = readFileSync(path.join(root, '.github', 'actionlint.yaml'), 'utf8');
    expect(actionlint).toContain('build-deploy.yml');
    expect(actionlint).toContain('unexpected key "queue"');
    expect(text.slice(closeJobAt)).not.toContain('pages-data');
    expect(text).toContain('cancel-in-progress: false');
    expect(text).not.toContain('cancel-in-progress: true');
    expect(text).toContain('timeout-minutes: 30');
    expect(text).toContain('timeout-minutes: 10');
    expect(text).toContain('npm run build-data');
    expect(text).toContain("DMI_PAUSE_MS: '2000'");
    expect(text).toContain('actions/upload-pages-artifact@fc324d3547104276b827a68afc52ff2a11cc49c9 # v5');
    expect(text).toContain('include-hidden-files: true');
    expect(text).toContain('actions/deploy-pages@368f82528645a54fb793d4d04e342629a3f51346 # v5');
    expect(text).toContain('name: github-pages');
    expect(text).toContain('needs: build');
    expect(text).not.toContain('contents: write');
    expect(text).toContain('issues:');
    expect(text).toContain('types: [opened]');
    expect(text).toContain("github.event.issue.title == 'build'");
    expect(text).toContain("github.event.issue.user.login == 'jsnielsendk'");
    expect(text).toContain("github.event.issue.author_association == 'OWNER'");
    expect(text).toContain('if: always()');
    expect(text).not.toContain('pull_request_target');
    const closeAt = text.indexOf('close-issue:');
    const issuesWriteAt = text.indexOf('issues: write');
    expect(closeAt).toBeGreaterThan(0);
    expect(issuesWriteAt).toBeGreaterThan(closeAt);
    expect(text.slice(0, closeAt)).not.toContain('issues: write');
    expect(text.indexOf('issues: write', issuesWriteAt + 1)).toBe(-1);
  });

  it('keeps contents write on the monthly keepalive job only', () => {
    const text = workflow('keepalive.yml');
    expect(text).toContain("cron: '17 6 1 * *'");
    expect(text).toContain('contents: read');
    expect(text).toContain('contents: write');
    expect(text).toContain('keepalive.txt');
    expect(text).toContain('timeout-minutes: 10');
    const writeAt = text.indexOf('contents: write');
    const jobAt = text.indexOf('commit:');
    expect(writeAt).toBeGreaterThan(jobAt);
    expect(text.slice(0, jobAt)).not.toContain('contents: write');
  });

  it('checks the published model run every hour and alarms with the built-in token', () => {
    const text = workflow('pages-watchdog.yml');
    const script = readFileSync(path.join(root, 'scripts', 'watchdog.ts'), 'utf8');
    expect(text).toContain("cron: '7 * * * *'");
    const crons = [...text.matchAll(/cron: '([^']+)'/g)].map((match) => match[1]);
    expect(crons).toEqual(['7 * * * *', '23 * * * *', '37 * * * *', '53 * * * *']);
    const minutes = crons.map((cron) => Number(cron.split(' ')[0]));
    expect(minutes.every((minute) => minute !== 0 && minute !== 17 && minute !== 47)).toBe(true);
    const gaps = minutes.map((minute, index) => {
      const next = minutes[(index + 1) % minutes.length] ?? minute;
      return (next - minute + 60) % 60;
    });
    expect(Math.max(...gaps)).toBeLessThanOrEqual(16);
    expect(text).toContain('workflow_dispatch:');
    expect(text).toContain('stale-test');
    expect(text).toContain('WATCHDOG_SCENARIO');
    expect(text).toContain('github.token');
    expect(text).toContain('actions: write');
    expect(text).toContain('issues: write');
    expect(text).toContain('Cloudflare Cron');
    expect(text).toContain('15 January 2027');
    expect(text).not.toContain('secrets.');
    expect(text).not.toContain('pull_request_target');
    expect(text).not.toContain('pull_request:');
    expect(text).not.toContain('github.sha');
    expect(text).toContain(
      "if: github.event_name == 'workflow_dispatch' && github.event.inputs.scenario == 'stale-test'",
    );
    expect(text).toContain('when DMI has a newer run');
    expect(text).not.toContain('older than 4 hours');
    expect(script).toContain('Pages-data er ikke friske');
    expect(script).toContain('Pages-data ældre end 6 t');
    expect(script).toContain('pages-stale');
    expect(script).toContain('WATCHDOG_PUBLISH_LAG_MS');
    expect(script).toContain('WATCHDOG_RUN_AGE_MS');
    expect(script).not.toContain('WATCHDOG_FORCE_MS');
    expect(script).not.toContain('WATCHDOG_ALARM_MS');
    expect(script).toContain("inputs: { force: 'true' }");
    const liveAt = text.indexOf('\n  live:');
    const staleAt = text.indexOf('\n  stale-test:');
    expect(staleAt).toBeGreaterThan(0);
    expect(text.slice(staleAt, liveAt)).not.toContain('actions: write');
    expect(text.slice(liveAt)).toContain('actions: write');
    expect(text.slice(liveAt)).toContain('ref: main');
  });
});
