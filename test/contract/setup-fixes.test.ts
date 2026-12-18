// Fixes from setting up a new Node and Swift project: CI installs npm packages before the verbs, `pr assets`
// takes absolute paths, pre-commit catches stale managed files, Swift counts for code shape, vale is pinned.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as core from '../../src/core/index.ts';
import { ciJob, read, tmpProject } from '../core/helpers.ts';

const git = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    encoding: 'utf8',
  });

test('CI installs npm packages from the lockfile, scripts ignored, after the offline check and before the verbs', async () => {
  const dir = await tmpProject();
  await core.init(dir);
  const install = 'npm ci --ignore-scripts';
  const checks = ciJob(await read(dir, '.github/workflows/agentkit.yml'), 'checks');
  assert.match(checks, /if \[ -f package-lock\.json \]; then\n\s+npm ci --ignore-scripts/);
  assert.ok(checks.indexOf('deps.ts check') < checks.indexOf(install), 'the lockfile is checked before it is installed');
  assert.ok(checks.indexOf(install) < checks.indexOf('verbs/check\n'), 'installed before verbs/check');
  const full = await read(dir, '.github/workflows/agentkit-full.yml');
  const shard = ciJob(full, 'contract-shard');
  assert.ok(shard.includes(install) && shard.indexOf(install) < shard.indexOf('verbs/contract\n'), 'installed before verbs/contract');
  assert.ok(
    shard.indexOf('deps.ts check') >= 0 && shard.indexOf('deps.ts check') < shard.indexOf(install),
    'this job checks the lockfile itself',
  );
});

test('the prose step pins vale to a version', async () => {
  const dir = await tmpProject();
  await core.init(dir);
  const checks = ciJob(await read(dir, '.github/workflows/agentkit.yml'), 'checks');
  assert.match(checks, /mise x vale@\d+\.\d+\.\d+ -- vale/);
  assert.doesNotMatch(checks, /vale@latest/);
});

test('new projects count Swift files for code shape', async () => {
  const dir = await tmpProject();
  git(dir, 'init', '-q', '-b', 'main');
  await core.init(dir);
  const cfg = JSON.parse(await read(dir, '.agentkit/shape.json')) as { include: string[] };
  assert.ok(cfg.include.includes('**/*.swift'));
  await mkdir(join(dir, 'Sources'), { recursive: true });
  await writeFile(join(dir, 'Sources/Big.swift'), 'let x = 1\n'.repeat(501));
  const r = spawnSync(process.execPath, [join(dir, '.agentkit/bin/shape.ts'), 'check'], { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /Sources\/Big\.swift/);
  // SwiftPM test targets live in Tests/ and get the test limit.
  await writeFile(join(dir, 'Sources/Big.swift'), 'let x = 1\n');
  await mkdir(join(dir, 'Tests/AppTests'), { recursive: true });
  await writeFile(join(dir, 'Tests/AppTests/BigTests.swift'), 'let x = 1\n'.repeat(600));
  const tests = spawnSync(process.execPath, [join(dir, '.agentkit/bin/shape.ts'), 'check'], { cwd: dir, encoding: 'utf8' });
  assert.equal(tests.status, 0, tests.stderr);
});

// A project with its first commit. PATH has Node alone: the hook must not need an agentkit install.
async function committedProject(): Promise<{ dir: string; env: NodeJS.ProcessEnv }> {
  const dir = await tmpProject();
  git(dir, 'init', '-q', '-b', 'main');
  await core.init(dir);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'chore: init', '--no-verify');
  const bin = await mkdtemp(join(tmpdir(), 'agentkit-node-'));
  await symlink(process.execPath, join(bin, 'node'));
  return { dir, env: { PATH: `${bin}:/usr/bin:/bin`, HOME: process.env.HOME } };
}

const preCommit = (dir: string, env: NodeJS.ProcessEnv) =>
  spawnSync(join(dir, '.githooks/pre-commit'), [], { cwd: dir, encoding: 'utf8', env });

test('pre-commit blocks a change to project.md, an overlay, config.json or pr.json that was not synced', async () => {
  const { dir, env } = await committedProject();
  assert.equal(preCommit(dir, env).status, 0, 'a freshly synced project passes');
  const edits: Array<[string, string]> = [
    ['.agentkit/project.md', '## Project\n\nA booking service.\n'],
    ['.agentkit/overlays/claude.md', '- Extra rule.\n'],
    ['.agentkit/config.json', '{ "tools": ["claude"] }\n'],
    ['.agentkit/pr.json', '{ "owners": ["@octo"] }\n'],
  ];
  for (const [rel, content] of edits) {
    await mkdir(join(dir, '.agentkit/overlays'), { recursive: true });
    await writeFile(join(dir, rel), content);
    const stale = preCommit(dir, env);
    assert.equal(stale.status, 1, `${rel}: ${stale.stdout}`);
    assert.match(stale.stderr, /changed since the last sync; run `agentkit sync`/, rel);
    await core.sync(dir);
    const synced = preCommit(dir, env);
    assert.equal(synced.status, 0, `${rel}: ${synced.stderr}`);
  }
});

test('pre-commit ignores other edits, and a lock without a fingerprint passes until the next sync', async () => {
  const { dir, env } = await committedProject();
  await writeFile(join(dir, 'notes.md'), 'notes\n');
  await writeFile(join(dir, '.agentkit/deps.json'), '{ "minReleaseAgeDays": 14, "exceptions": [] }\n');
  assert.equal(preCommit(dir, env).status, 0);

  const lock = JSON.parse(await read(dir, '.agentkit/lock.json')) as Record<string, unknown>;
  assert.match(String(lock.inputs), /^[0-9a-f]{64}$/);
  delete lock.inputs;
  await writeFile(join(dir, '.agentkit/lock.json'), `${JSON.stringify(lock, null, 2)}\n`);
  await writeFile(join(dir, '.agentkit/project.md'), '## Project\n\nChanged.\n');
  assert.equal(preCommit(dir, env).status, 0, 'older lock: nothing to compare');
  await core.sync(dir);
  await writeFile(join(dir, '.agentkit/project.md'), '## Project\n\nChanged again.\n');
  assert.equal(preCommit(dir, env).status, 1);
});

test('verify reports an unsynced input even when the rendered output is unchanged', async () => {
  const { dir } = await committedProject();
  assert.deepEqual(await core.verify(dir), []);
  const pr = JSON.parse(await read(dir, '.agentkit/pr.json')) as { risk: { maxLowLines: number } };
  pr.risk.maxLowLines = 300;
  await writeFile(join(dir, '.agentkit/pr.json'), `${JSON.stringify(pr, null, 2)}\n`);
  assert.deepEqual(await core.verify(dir), [{ path: '.agentkit/lock.json', kind: 'stale' }]);
  await core.sync(dir);
  assert.deepEqual(await core.verify(dir), []);
});

test('a sync that leaves a conflict does not record the new fingerprint', async () => {
  const { dir, env } = await committedProject();
  await writeFile(join(dir, 'AGENTS.md'), `${await read(dir, 'AGENTS.md')}local edit\n`);
  await writeFile(join(dir, '.agentkit/project.md'), '## Project\n\nNew text.\n');
  const r = await core.sync(dir);
  assert.deepEqual(r.conflicts, [{ path: 'AGENTS.md', kind: 'modified' }]);
  assert.equal(preCommit(dir, env).status, 1, 'the output is still stale');
  await core.sync(dir, { force: true });
  assert.equal(preCommit(dir, env).status, 0);
});
