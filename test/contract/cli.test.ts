import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { PKG_ROOT } from '../../src/paths.ts';
import type { ProjectStatus } from '../../src/types.ts';
import { exists, read, tmpProject } from '../core/helpers.ts';

const cli = (...args: string[]) => spawnSync(process.execPath, [join(PKG_ROOT, 'src/cli.ts'), ...args], { encoding: 'utf8' });

test('cli: init, sync, verify, status exit codes', async () => {
  const dir = await tmpProject('cli-proj');

  const init = cli('init', dir);
  assert.equal(init.status, 0, init.stderr);
  assert.match(init.stdout, /^write {3}AGENTS\.md$/m);
  assert.ok(await exists(dir, '.agentkit/lock.json'));

  const sync = cli('sync', dir);
  assert.equal(sync.status, 0, sync.stderr);
  assert.doesNotMatch(sync.stdout, /^write/m);

  assert.equal(cli('verify', dir).status, 0);

  const status = cli('status', dir, '--json');
  assert.equal(status.status, 0, status.stderr);
  const s: ProjectStatus = JSON.parse(status.stdout);
  assert.equal(s.name, 'cli-proj');
  assert.equal(s.managed, true);
  assert.equal(s.current, true);
  assert.deepEqual(s.drift, []);
  assert.equal(s.verbs.check, 'stub');

  await appendFile(join(dir, 'AGENTS.md'), 'local edit\n');
  const drift = cli('verify', dir);
  assert.equal(drift.status, 1);
  assert.match(drift.stderr, /modified\s+AGENTS\.md/);

  const conflict = cli('sync', dir);
  assert.equal(conflict.status, 1);
  assert.match(conflict.stderr, /conflict AGENTS\.md/);
  assert.match(await read(dir, 'AGENTS.md'), /local edit/);

  const forced = cli('sync', dir, '--force');
  assert.equal(forced.status, 0, forced.stderr);
  assert.match(forced.stdout, /^write {3}AGENTS\.md$/m);
  assert.equal(cli('verify', dir).status, 0);
});
