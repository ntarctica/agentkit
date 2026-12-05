// verbs/audit runs in its own job in the on-demand full workflow, not on pull requests.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as core from '../../src/core/index.ts';
import { ciJob as job, read, tmpProject } from '../core/helpers.ts';

test('verbs/audit runs in its own audit job in agentkit-full.yml, not in the PR workflow', async () => {
  const dir = await tmpProject();
  await core.init(dir);
  assert.doesNotMatch(await read(dir, '.github/workflows/agentkit.yml'), /name: verbs\/audit|^ {2}audit:/m);
  const ci = await read(dir, '.github/workflows/agentkit-full.yml');
  assert.doesNotMatch(job(ci, 'checks'), /verbs\/audit/);
  const audit = job(ci, 'audit');
  assert.doesNotMatch(audit, /\n {4}(if|needs):/, 'no if or needs: needs serializes it');
  assert.match(audit, /- uses: actions\/checkout@/);
  assert.match(audit, /- uses: jdx\/mise-action@/);
  assert.ok(audit.indexOf('mise-action') < audit.indexOf('name: verbs/audit'), 'mise before verbs/audit');
  assert.match(audit, /\[ ! -f verbs\/audit \] \|\| grep -q 'agentkit: unimplemented' verbs\/audit/, 'skips a stub or missing verb');
});
