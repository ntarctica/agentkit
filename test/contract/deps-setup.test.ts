// Boundary suite for dependency policy setup: init output, status hints, rendered CI and AGENTS.md text.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { init, status } from '../../src/core/index.ts';
import { ciJob, exists, read, tmpProject } from '../core/helpers.ts';
import { json, put } from './deps-fake.ts';

test('init writes deps.json without an allowlist and a project .npmrc with min-release-age', async () => {
  const dir = await tmpProject();
  await writeFile(join(dir, 'package.json'), json({ dependencies: { zod: '^4' } }));
  await init(dir);
  assert.deepEqual(JSON.parse(await read(dir, '.agentkit/deps.json')), { minReleaseAgeDays: 7, exceptions: [] });
  assert.match(await read(dir, '.npmrc'), /^min-release-age=7$/m);

  const plain = await tmpProject();
  await init(plain);
  assert.ok(!(await exists(plain, '.npmrc')), 'no .npmrc without package.json');

  const own = await tmpProject();
  await put(own, 'package.json', json({}));
  await put(own, '.npmrc', 'save-exact=true\n');
  await init(own);
  assert.equal(await read(own, '.npmrc'), 'save-exact=true\n', 'an existing .npmrc is project-owned');
});

test('status hints at old allowlist keys and a missing min-release-age', async () => {
  const dir = await tmpProject();
  await put(dir, 'package.json', json({}));
  await init(dir);
  assert.deepEqual(
    (await status(dir)).lint.filter((l) => /deps|npmrc/.test(l)),
    [],
  );
  await put(dir, '.agentkit/deps.json', json({ npm: { allow: [] }, minReleaseAgeDays: 7, exceptions: [] }));
  await put(dir, '.npmrc', 'save-exact=true\n');
  const lint = (await status(dir)).lint.join('\n');
  assert.match(lint, /\.agentkit\/deps\.json: npm\.allow and cargo\.allow are no longer read; remove them/);
  assert.match(lint, /\.npmrc: add min-release-age=7/);
});

test('the gate job audits dependency changes against main on a fresh runner; checks does not', async () => {
  const dir = await tmpProject();
  await init(dir);
  const pr = await read(dir, '.github/workflows/agentkit.yml');
  const full = await read(dir, '.github/workflows/agentkit-full.yml');
  for (const ci of [pr, full]) assert.doesNotMatch(ciJob(ci, 'checks'), /deps\.ts audit/, 'no audit in checks');
  assert.match(ciJob(full, 'audit'), /verbs\/audit/, 'the full workflow keeps its audit job');

  const gate = ciJob(pr, 'gate');
  assert.match(gate, /\n {4}if: always\(\)\n/);
  assert.match(gate, /\n {4}needs: checks\n/);
  assert.doesNotMatch(gate, /mise/, 'no repository toolchain config in gate');
  const passed = gate.indexOf('"${{ needs.checks.result }}" != success');
  const checkout = gate.search(/- uses: actions\/checkout@[0-9a-f]{40}\b/);
  const node = gate.search(/- uses: actions\/setup-node@[0-9a-f]{40}\b/);
  const audit = gate.indexOf('audit --changed');
  assert.ok(passed >= 0 && passed < checkout && checkout < node && node < audit, 'checks result, checkout, node, audit in order');
  const steps = gate.split('\n      - ').length - 1;
  assert.equal(steps, 4, 'nothing else runs in gate');
  const run = gate.slice(gate.lastIndexOf('- name: dependency audit'));
  assert.match(gate, /ref: \$\{\{ github\.event\.pull_request\.head\.sha \}\}/, 'the head commit, not the merge with the PR base');
  assert.match(gate, /fetch-depth: 0/);
  assert.match(run, /base=\$\(git -C pr merge-base origin\/main HEAD\)/);
  assert.doesNotMatch(gate, /pull_request\.base/, 'the base is main, not the PR base branch');
  assert.match(run, /cd "\$RUNNER_TEMP"/, 'node starts outside the checkout');
  assert.match(
    run,
    /env -i PATH="\$PATH" HOME="\$HOME" CI=true AGENTKIT_BASE="\$base" node "[^"]*\.agentkit\/bin\/deps\.ts" audit --changed/,
  );
});

test('AGENTS.md states the dependency rules without an allowlist', async () => {
  const dir = await tmpProject();
  await init(dir);
  const agents = await read(dir, 'AGENTS.md');
  const section = agents.slice(agents.indexOf('## Dependencies'), agents.indexOf('\n## ', agents.indexOf('## Dependencies') + 1));
  assert.doesNotMatch(section, /npm\.allow|cargo\.allow|allowlist/);
  assert.match(section, /--package-lock-only --ignore-scripts/);
  assert.match(section, /verbs\/audit/);
  assert.match(section, /npm ci/);
  assert.match(section, /try/);
  assert.match(section, /exception/i);
});
