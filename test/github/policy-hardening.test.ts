// Regressions from the first review of the PR workflow: renames and self-edited policy config.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toPrFiles } from '../../src/github/index.ts';
import { DEFAULT_CONFIG, riskTier } from '../../src/github/policy.ts';

test('a rename out of a high-risk path is scored by its old path', () => {
  const files = toPrFiles([{ filename: 'old/commit-msg', previous_filename: '.githooks/commit-msg', additions: 0, deletions: 0 }]);
  assert.deepEqual(
    files.map((f) => f.path),
    ['old/commit-msg', '.githooks/commit-msg'],
  );
  assert.equal(riskTier({ files, labels: [], body: '', config: DEFAULT_CONFIG }).tier, 'high');
});

test('changing .agentkit/pr.json is high risk even under a config that lists nothing as high risk', () => {
  const lax = { risk: { high: [], maxLowLines: 1e9, maxLowFiles: 1e9 }, ui: [] };
  const r = riskTier({ files: [{ path: '.agentkit/pr.json', additions: 3, deletions: 3 }], labels: [], body: '', config: lax });
  assert.equal(r.tier, 'high');
});

test('a section holding only nested comments counts as empty', async () => {
  const { withoutComments } = await import('../../src/github/policy.ts');
  assert.equal(withoutComments('<!-<!---->- x -->').trim(), '');
  assert.equal(withoutComments('<!-- a --> kept <!-- b -->').trim(), 'kept');
});
