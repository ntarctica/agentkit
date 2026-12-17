// Review findings on delegated execute: checkpoints the pre-commit hook allows, and handling by reason.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { PKG_ROOT } from '../../src/paths.ts';

const kit = (rel: string) => readFile(join(PKG_ROOT, 'kit', rel), 'utf8');

test('the implementer never commits a failing test: pre-commit runs verbs/check', async () => {
  const body = await kit('claude/implementer.md');
  for (const line of body.split('\n')) {
    assert.doesNotMatch(line, /failing test.*commit|commit.*failing test/i, line);
  }
  assert.match(body, /commit.*verbs\/check`? passes|verbs\/check`? passes.*commit/i);
  assert.match(body, /uncommitted/i, 'report lists uncommitted work when blocked');
});

test('blocked reports carry a kind, and only capability is retried', async () => {
  const body = await kit('claude/implementer.md');
  assert.match(body, /blocked: capability \| access \| decision \| design/);
  const execute = await kit('workflows/execute.md');
  assert.match(execute, /`capability`[^\n]*take the slice over yourself/);
  assert.match(execute, /`access` or `decision`[^\n]*human/);
  assert.match(execute, /`design`[^\n]*`plan`/);
});
