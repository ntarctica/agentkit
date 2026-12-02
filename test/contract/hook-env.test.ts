// Git exports GIT_DIR, GIT_INDEX_FILE and similar variables to hooks. Verbs started from a hook must not inherit
// them: a test that runs `git init` or `git -C <tmp> commit` would otherwise act on the real repository (seen: the
// repo flipped to core.bare=true, fixture commits on a real branch, `git branch -M main` renaming a real branch).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as core from '../../src/core/index.ts';
import { tmpProject } from '../core/helpers.ts';

const LEAKY = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY'];

// A verb that records which git variables it sees.
const recorder = (out: string) => `#!/bin/sh\nenv | grep '^GIT_' | cut -d= -f1 > "${out}"\n`;

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined } as NodeJS.ProcessEnv,
  }).trim();
}

async function project(): Promise<{ dir: string; seen: string }> {
  const dir = await tmpProject();
  await core.init(dir);
  const seen = join(await mkdtemp(join(tmpdir(), 'agentkit-hookenv-')), 'seen');
  for (const verb of ['check', 'contract', 'audit']) {
    await writeFile(join(dir, 'verbs', verb), recorder(`${seen}.${verb}`));
    await chmod(join(dir, 'verbs', verb), 0o755);
  }
  await writeFile(join(dir, 'verbs', 'fmt'), '#!/bin/sh\nexit 0\n');
  await chmod(join(dir, 'verbs', 'fmt'), 0o755);
  await writeFile(join(dir, 'mise.toml'), '');
  return { dir, seen };
}

test('verbs started by pre-commit see none of the hook git variables', async () => {
  const { dir, seen } = await project();
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'chore: initial');
  const vars = (await readFile(`${seen}.check`, 'utf8')).split('\n').filter(Boolean);
  for (const v of LEAKY) assert.ok(!vars.includes(v), `${v} leaked into verbs/check: ${vars.join(', ')}`);
});

test('verbs started by pre-push see none of the hook git variables', async () => {
  const { dir, seen } = await project();
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'chore: initial');
  const remote = await mkdtemp(join(tmpdir(), 'agentkit-hookenv-remote-'));
  execFileSync('git', ['init', '-q', '--bare', remote]);
  git(dir, 'remote', 'add', 'origin', remote);
  git(dir, 'push', '-q', 'origin', 'HEAD:refs/heads/feature');
  const vars = (await readFile(`${seen}.contract`, 'utf8')).split('\n').filter(Boolean);
  for (const v of LEAKY) assert.ok(!vars.includes(v), `${v} leaked into verbs/contract: ${vars.join(', ')}`);
});

test('in a linked worktree, verbs started by pre-commit and pre-push see no GIT_DIR or GIT_INDEX_FILE', async () => {
  const { dir, seen } = await project();
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'chore: initial');
  const wt = join(await mkdtemp(join(tmpdir(), 'agentkit-hookenv-wt-')), 'wt');
  git(dir, 'worktree', 'add', '-q', '-b', 'feature', wt);
  await writeFile(join(wt, 'note.txt'), 'x\n');
  git(wt, 'add', 'note.txt');
  git(wt, 'commit', '-qm', 'docs: note');
  const remote = await mkdtemp(join(tmpdir(), 'agentkit-hookenv-remote-'));
  execFileSync('git', ['init', '-q', '--bare', remote]);
  git(wt, 'remote', 'add', 'origin', remote);
  git(wt, 'push', '-q', 'origin', 'HEAD:refs/heads/feature');
  for (const verb of ['check', 'contract']) {
    const vars = (await readFile(`${seen}.${verb}`, 'utf8')).split('\n').filter(Boolean);
    for (const v of ['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE', 'GIT_COMMON_DIR'])
      assert.ok(!vars.includes(v), `${v} leaked into verbs/${verb}: ${vars.join(', ')}`);
  }
});
