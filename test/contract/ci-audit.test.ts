// verbs/audit is network-bound: it runs in its own job beside gate, so it does not add to gate's wall time.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as core from '../../src/core/index.ts';
import { read, tmpProject } from '../core/helpers.ts';

function job(ci: string, name: string): string {
  const start = ci.indexOf(`\n  ${name}:\n`);
  assert.ok(start >= 0, `job ${name} exists`);
  const rest = ci.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z-]+:\n/);
  return next < 0 ? rest : rest.slice(0, next + 1);
}

test('verbs/audit runs in its own audit job, not in gate', async () => {
  const dir = await tmpProject();
  await core.init(dir);
  const ci = await read(dir, '.github/workflows/agentkit.yml');
  assert.doesNotMatch(job(ci, 'gate'), /verbs\/audit/);
  const audit = job(ci, 'audit');
  assert.doesNotMatch(audit, /\n {4}(if|needs):/, 'no if or needs: a skipped run would count as passing, and needs serializes it');
  assert.match(audit, /- uses: actions\/checkout@/);
  assert.match(audit, /- uses: jdx\/mise-action@/);
  assert.ok(audit.indexOf('mise-action') < audit.indexOf('name: verbs/audit'), 'mise before verbs/audit');
  assert.match(audit, /\[ ! -f verbs\/audit \] \|\| grep -q 'agentkit: unimplemented' verbs\/audit/, 'skips a stub or missing verb');
});
