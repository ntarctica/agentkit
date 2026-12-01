// `agentkit pr push` sends follow-up commits to the PR branch and never pushes the base branch.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PKG_ROOT } from '../../src/paths.ts';

const git = (dir: string, ...a: string[]) =>
  execFileSync(
    'git',
    [
      '-C',
      dir,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'tag.gpgsign=false',
      '-c',
      'core.hooksPath=/dev/null',
      ...a,
    ],
    {
      encoding: 'utf8',
    },
  ).trim();
const cli = (dir: string, ...a: string[]) =>
  spawnSync(process.execPath, [join(PKG_ROOT, 'src/cli.ts'), ...a], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, AGENTKIT_GITHUB_REPO: 'acme/shop' },
  });

test('pr push pushes the branch and refuses main', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentkit-push-'));
  const origin = join(root, 'origin.git');
  const dir = join(root, 'work');
  execFileSync('git', ['init', '-q', '--bare', origin]);
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  await writeFile(join(dir, 'a.txt'), '1\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'chore: a');
  git(dir, 'remote', 'add', 'origin', origin);
  git(dir, 'push', '-q', 'origin', 'main');

  const onMain = cli(dir, 'pr', 'push');
  assert.equal(onMain.status, 1);
  assert.match(onMain.stderr, /pull request/);

  git(dir, 'checkout', '-qb', 'fix/x');
  await writeFile(join(dir, 'a.txt'), '2\n');
  git(dir, 'commit', '-qam', 'fix: a');
  const r = cli(dir, 'pr', 'push');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(git(origin, 'rev-parse', 'refs/heads/fix/x'), git(dir, 'rev-parse', 'HEAD'));
});
