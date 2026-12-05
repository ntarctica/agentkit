// Code checks run only when the PR head changes; pr-policy runs on every PR event. Two workflows, so events that
// change only metadata start no code jobs and create no skipped `gate` or `audit` check that would count as passing.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as core from '../../src/core/index.ts';
import { ciJob, read, tmpProject } from '../core/helpers.ts';

async function workflows(): Promise<{ code: string; policy: string }> {
  const dir = await tmpProject();
  await core.init(dir);
  return { code: await read(dir, '.github/workflows/agentkit.yml'), policy: await read(dir, '.github/workflows/agentkit-policy.yml') };
}

const on = (wf: string): string => /\non:\n((?: {2}.*\n)+)/.exec(wf)?.[1] ?? '';
const jobs = (wf: string): string[] => [...wf.slice(wf.indexOf('\njobs:\n')).matchAll(/\n {2}([a-z-]+):\n/g)].map((m) => m[1]);

test('code checks run only on pull_request opened, synchronize and reopened', async () => {
  const { code } = await workflows();
  assert.equal(on(code), '  pull_request:\n    types: [opened, synchronize, reopened]\n');
  assert.doesNotMatch(code, /\n {2}push:|pull_request_review|pull_request_target/, 'no push to main, no review runs');
  assert.deepEqual(jobs(code), ['checks', 'contract-shard', 'gate', 'audit']);
});

test('no code job can be skipped: only gate has an if, and it is always()', async () => {
  const { code } = await workflows();
  for (const job of ['checks', 'contract-shard', 'audit']) assert.doesNotMatch(ciJob(code, job), /\n {4}if:/, job);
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
    '  pull_request:\n    types: [opened, edited, synchronize, reopened, labeled, unlabeled]\n  pull_request_review:\n    types: [submitted, dismissed]\n',
  );
  assert.deepEqual(jobs(policy), ['policy']);
  assert.doesNotMatch(ciJob(policy, 'policy'), /\n {4}if:/, 'never skipped');
  assert.doesNotMatch(code, /pr-policy/, 'the code workflow does not run pr-policy');
  assert.match(policy, /^# Managed by agentkit\. Do not edit\.\n/);
});
