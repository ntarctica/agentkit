// Fixes from setting up a new Node and Swift project: CI installs npm packages before the verbs, `pr assets`
// takes absolute paths, pre-commit catches stale managed files, Swift counts for code shape, vale is pinned.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as core from '../../src/core/index.ts';
import { PKG_ROOT } from '../../src/paths.ts';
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
});

// A project with a commit, and an `agentkit` command on PATH that runs this checkout.
async function committedProject(): Promise<{ dir: string; env: NodeJS.ProcessEnv }> {
  const dir = await tmpProject();
  git(dir, 'init', '-q', '-b', 'main');
  await core.init(dir);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'chore: init', '--no-verify');
  const bin = await mkdtemp(join(tmpdir(), 'agentkit-bin-'));
  await writeFile(join(bin, 'agentkit'), `#!/bin/sh\nexec "${process.execPath}" "${join(PKG_ROOT, 'src/cli.ts')}" "$@"\n`);
  await chmod(join(bin, 'agentkit'), 0o755);
  // Node alone, by symlink: its own directory may hold an installed agentkit.
  await symlink(process.execPath, join(bin, 'node'));
  return { dir, env: { PATH: `${bin}:/usr/bin:/bin`, HOME: process.env.HOME } };
}

const preCommit = (dir: string, env: NodeJS.ProcessEnv) =>
  spawnSync(join(dir, '.githooks/pre-commit'), [], { cwd: dir, encoding: 'utf8', env });

test('pre-commit blocks a project.md change that was not synced, and passes once it is', async () => {
  const { dir, env } = await committedProject();
  await writeFile(join(dir, '.agentkit/project.md'), '## Project\n\nA booking service.\n');
  git(dir, 'add', '-A');
  const stale = preCommit(dir, env);
  assert.equal(stale.status, 1, stale.stderr);
  assert.match(stale.stderr, /stale\s+AGENTS\.md/);
  assert.match(stale.stderr, /agentkit sync/);

  await core.sync(dir);
  git(dir, 'add', '-A');
  const synced = preCommit(dir, env);
  assert.equal(synced.status, 0, synced.stderr);
});

test('pre-commit does not run verify for other changes, and only warns when agentkit is not installed', async () => {
  const { dir, env } = await committedProject();
  // Drift that this commit did not cause: an unstaged edit to a managed file.
  await writeFile(join(dir, 'AGENTS.md'), 'edited\n');
  await writeFile(join(dir, 'notes.md'), 'notes\n');
  git(dir, 'add', 'notes.md');
  assert.equal(preCommit(dir, env).status, 0);

  git(dir, 'checkout', '-q', 'AGENTS.md');
  await writeFile(join(dir, '.agentkit/project.md'), '## Project\n\nChanged.\n');
  git(dir, 'add', '-A');
  const nodeOnly = await mkdtemp(join(tmpdir(), 'agentkit-node-'));
  await symlink(process.execPath, join(nodeOnly, 'node'));
  const without = preCommit(dir, { ...env, PATH: `${nodeOnly}:/usr/bin:/bin` });
  assert.equal(without.status, 0, without.stderr);
  assert.match(without.stderr, /agentkit is not on PATH/);
});
