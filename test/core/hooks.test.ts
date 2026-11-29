import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { init } from '../../src/core/index.ts';
import { exists, tmpProject } from './helpers.ts';

// PATH without mise: the hooks must call the verbs directly.
const run = (dir: string, rel: string) =>
  spawnSync(join(dir, rel), [], { cwd: dir, input: '{}', encoding: 'utf8', env: { PATH: '/usr/bin:/bin', CLAUDE_PROJECT_DIR: dir } });

async function setVerb(dir: string, verb: string, body: string): Promise<void> {
  await writeFile(join(dir, 'verbs', verb), `#!/bin/sh\n${body}\n`);
  await chmod(join(dir, 'verbs', verb), 0o755);
}

test('stop gate: stub skip, block on failure, give up on third failure, reset on pass', async () => {
  const dir = await tmpProject();
  await init(dir);
  const gate = '.agentkit/hooks/stop-gate.sh';

  const stub = run(dir, gate);
  assert.equal(stub.status, 0);
  assert.match(stub.stderr, /stub/);

  await setVerb(dir, 'check', 'echo "lint: 2 errors"; exit 1');
  for (const attempt of [1, 2]) {
    const r = run(dir, gate);
    assert.equal(r.status, 2, `attempt ${attempt}`);
    assert.match(r.stderr, /lint: 2 errors/);
  }
  const third = run(dir, gate);
  assert.equal(third.status, 0);
  assert.match(third.stderr, /gave up/);

  assert.equal(run(dir, gate).status, 2);
  assert.ok(await exists(dir, '.agentkit/.state/stop-attempts'));
  await setVerb(dir, 'check', 'exit 0');
  assert.equal(run(dir, gate).status, 0);
  assert.equal(await exists(dir, '.agentkit/.state/stop-attempts'), false);
});

test('post-edit hook always exits 0', async () => {
  const dir = await tmpProject();
  await init(dir);
  assert.equal(run(dir, '.agentkit/hooks/post-edit.sh').status, 0);
  await setVerb(dir, 'fmt', 'touch formatted; exit 3');
  assert.equal(run(dir, '.agentkit/hooks/post-edit.sh').status, 0);
  assert.ok(await exists(dir, 'formatted'));
});

test('git hooks: stubs skipped with warning, failing verb blocks', async () => {
  const dir = await tmpProject();
  await init(dir);
  const skipped = run(dir, '.githooks/pre-commit');
  assert.equal(skipped.status, 0);
  assert.match(skipped.stderr, /verbs\/fmt is a stub/);
  assert.match(skipped.stderr, /verbs\/check is a stub/);

  await setVerb(dir, 'fmt', '[ "$1" = --check ] || exit 9');
  await setVerb(dir, 'check', 'exit 1');
  assert.equal(run(dir, '.githooks/pre-commit').status, 1);
  await setVerb(dir, 'check', 'exit 0');
  assert.equal(run(dir, '.githooks/pre-commit').status, 0);

  assert.equal(run(dir, '.githooks/pre-push').status, 0);
  await setVerb(dir, 'contract', 'exit 1');
  assert.equal(run(dir, '.githooks/pre-push').status, 1);
});
