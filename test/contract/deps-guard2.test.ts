// Boundary suite for guard tricks: a heredoc piped into a shell, and flags that cancel --ignore-scripts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bash, project, writeNpm } from './deps-fake.ts';

async function npmProject(): Promise<string> {
  const dir = await project();
  await writeNpm(dir, { 'left-pad': '^1.3.0' }, { 'left-pad': '1.3.0' });
  return dir;
}

test('guard: a heredoc whose command is in a pipeline with a shell is checked as commands', async () => {
  const dir = await npmProject();
  const body = '\nnpm install is-odd\nEOF';
  for (const cmd of [`cat <<EOF | sh${body}`, `cat <<'EOF' | tee x.log | bash -s${body}`, `cat <<-EOF | env FOO=1 zsh${body}`]) {
    assert.equal(await bash(dir, cmd), 'deny', cmd);
  }
  assert.equal(await bash(dir, `cat <<EOF | grep install${body}`), 'allow', 'no shell in the pipeline');
  assert.equal(await bash(dir, `cat <<EOF > notes.md${body}\nsh -c true`), 'allow', 'a shell after the pipeline does not read the body');
});

test('guard: --ignore-scripts=false and --no-ignore-scripts cancel the flag', async () => {
  const dir = await npmProject();
  const lock = '--package-lock-only';
  for (const flags of ['--ignore-scripts --ignore-scripts=false', '--ignore-scripts --no-ignore-scripts', '--no-ignore-scripts']) {
    assert.equal(await bash(dir, `npm i is-odd ${lock} ${flags}`), 'deny', flags);
  }
  assert.equal(await bash(dir, `npm i is-odd ${lock} --ignore-scripts=true`), 'allow');
  assert.equal(await bash(dir, `npm i is-odd ${lock} --no-ignore-scripts --ignore-scripts`), 'allow', 'the last flag wins');
  assert.equal(await bash(dir, 'npm i is-odd --ignore-scripts --package-lock-only=false'), 'deny');
});
