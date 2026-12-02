// verbs/check is the fast unit gate (20 s per test); boundary tests run only in verbs/contract (60 s per test),
// so slow process-heavy integration tests do not time out the fast gate and red acceptance tests do not block commits.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { PKG_ROOT } from '../../src/paths.ts';

const verb = (name: string) => readFile(join(PKG_ROOT, 'verbs', name), 'utf8');
const runs = (script: string) => script.split('\n').filter((l) => /node --test/.test(l));

test('verbs/check runs every test directory except test/contract, with the unit timeout', async () => {
  const check = await verb('check');
  const lines = runs(check);
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.doesNotMatch(lines[0], /'test\/\*\*/, 'no catch-all glob that includes test/contract');
  assert.match(lines[0], /\$unit_flags \$units$/);
  assert.match(check, /units=\$\(find test -name '\*\.test\.ts' -not -path 'test\/contract\/\*'/, 'every test dir except contract');
  assert.match(check, /\[ -n "\$units" \] \|\| \{/, 'an empty list fails instead of falling back to default discovery');
  const node = await verb('_node');
  assert.match(node, /unit_flags="--test-timeout=20000 --test-force-exit"/);
  assert.match(node, /contract_flags="--test-timeout=60000 --test-force-exit"/);
});

test('verbs/contract runs test/contract with the boundary timeout', async () => {
  const [line] = runs(await verb('contract'));
  assert.match(line, /\$contract_flags/);
  assert.match(line, /test\/contract/);
});
