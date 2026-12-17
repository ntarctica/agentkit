// Code checks run only when the PR head changes; pr-policy runs on every PR event; the full suite only on demand.
// Separate workflows, so events that change only metadata create no skipped `gate` check that would count as passing.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as core from '../../src/core/index.ts';
import { ciJob, read, tmpProject } from '../core/helpers.ts';

async function workflows(): Promise<{ code: string; policy: string; full: string }> {
  const dir = await tmpProject();
  await core.init(dir);
  const wf = (name: string) => read(dir, `.github/workflows/${name}`);
  return { code: await wf('agentkit.yml'), policy: await wf('agentkit-policy.yml'), full: await wf('agentkit-full.yml') };
}

const on = (wf: string): string => /\non:\n((?: {2}.*\n)+)/.exec(wf)?.[1] ?? '';
const jobs = (wf: string): string[] => [...wf.slice(wf.indexOf('\njobs:\n')).matchAll(/\n {2}([a-z-]+):\n/g)].map((m) => m[1]);

test('pull requests run only checks and gate, on opened, synchronize and reopened', async () => {
  const { code } = await workflows();
  assert.equal(on(code), '  pull_request:\n    types: [opened, synchronize, reopened]\n');
  assert.doesNotMatch(code, /\n {2}push:|pull_request_review|pull_request_target/, 'no push to main, no review runs');
  assert.deepEqual(jobs(code), ['checks', 'gate']);
});

test('no code job can be skipped: only gate has an if, and it is always()', async () => {
  const { code } = await workflows();
  assert.doesNotMatch(ciJob(code, 'checks'), /\n {4}if:/);
  const ifs = [...code.matchAll(/\n {4}if: (.*)\n/g)].map((m) => m[1]);
  assert.deepEqual(ifs, ['always()']);
});

test('a new push cancels the older run for the same PR', async () => {
  const { code } = await workflows();
  assert.match(code, /\nconcurrency:\n {2}group: agentkit-\$\{\{ github\.event\.pull_request\.number \}\}\n {2}cancel-in-progress: true\n/);
});

test('pr-policy runs from its own workflow on every PR event and review', async () => {
  const { code, policy } = await workflows();
  assert.equal(
    on(policy),
    '  pull_request:\n    types: [opened, edited, synchronize, reopened, labeled, unlabeled, assigned, unassigned]\n  pull_request_review:\n    types: [submitted, dismissed]\n',
  );
  assert.deepEqual(jobs(policy), ['policy']);
  assert.doesNotMatch(ciJob(policy, 'policy'), /\n {4}if:/, 'never skipped');
  assert.doesNotMatch(code, /pr-policy/, 'the code workflow does not run pr-policy');
  assert.match(policy, /^# Managed by agentkit\. Do not edit\.\n/);
});

test('the full suite runs only on manual dispatch and cannot report a required check', async () => {
  const { full, code } = await workflows();
  assert.equal(on(full), '  workflow_dispatch:\n');
  assert.deepEqual(jobs(full), ['checks', 'contract-shard', 'audit', 'full']);
  assert.doesNotMatch(
    full,
    /\n {2}(gate|policy):\n|\n {4}name: (gate|pr-policy)\b|pr-policy/,
    'no job or check named gate, no pr-policy status',
  );
  assert.equal(ciJob(full, 'checks'), ciJob(code, 'checks'), 'one checks job, shared');
});
