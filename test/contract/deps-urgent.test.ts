// Boundary suite for getting an urgent fix in: a fix newer than the release-age setting is added with
// --min-release-age=0 on the lock-only step, and the audit decides.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { init } from '../../src/core/index.ts';
import { read, tmpProject } from '../core/helpers.ts';
import { audit, commitAll, DAY, decide, project, writeNpm } from './deps-fake.ts';

const urgent = /--min-release-age=0/;

test('the audit hints at --min-release-age=0 for an advisory fixed by a release younger than the setting', async () => {
  const dir = await project();
  await writeNpm(dir, {}, { foo: '1.0.0' });
  const sha = commitAll(dir);
  const cfg = (days: number) => ({
    npm: { foo: { versions: { '1.0.0': {}, '1.0.1': { time: new Date(Date.now() - days * DAY).toISOString() } } } },
    vulns: { 'npm:foo@1.0.0': ['GHSA-x'] },
    advisories: { 'GHSA-x': [{ ecosystem: 'npm', name: 'foo', fixed: ['1.0.1'] }] },
  });
  const young = await audit(dir, cfg(2), { AGENTKIT_BASE: sha });
  assert.equal(young.status, 0, young.stderr);
  assert.match(young.stderr, /hint: foo@1\.0\.0: GHSA-x is fixed in foo@1\.0\.1, published 2 days ago/);
  assert.match(young.stderr, /npm install foo@1\.0\.1 --package-lock-only --ignore-scripts --min-release-age=0/);
  const old = await audit(dir, cfg(30), { AGENTKIT_BASE: sha });
  assert.doesNotMatch(old.stderr, urgent, 'npm installs an old enough fix without the override');
});

test('the guard message and AGENTS.md give the --min-release-age=0 step for urgent fixes', async () => {
  const dir = await project();
  const { reason } = await decide(dir, { tool_name: 'Bash', tool_input: { command: 'npm i is-odd' } });
  assert.match(reason, urgent);
  const fresh = await tmpProject();
  await init(fresh);
  const agents = await read(fresh, 'AGENTS.md');
  const section = agents.slice(agents.indexOf('## Dependencies'), agents.indexOf('\n## ', agents.indexOf('## Dependencies') + 1));
  assert.match(section, urgent);
  assert.match(section, /the audit decides/);
});
