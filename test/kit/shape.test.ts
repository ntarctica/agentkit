// Unit tests for kit/bin/shape.ts, run as a script in a throwaway git repo.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { PKG_ROOT } from '../../src/paths.ts';

const lines = (n: number) => `${Array.from({ length: n }, (_, i) => `const a${i} = ${i};`).join('\n')}\n`;

function repo(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'shape-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  mkdirSync(join(dir, '.agentkit/bin'), { recursive: true });
  copyFileSync(join(PKG_ROOT, 'kit/bin/shape.ts'), join(dir, '.agentkit/bin/shape.ts'));
  for (const [rel, content] of Object.entries(files)) put(dir, rel, content);
  return dir;
}

function put(dir: string, rel: string, content: string): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), content);
}

function shape(dir: string, ...args: string[]) {
  const r = spawnSync(process.execPath, [join(dir, '.agentkit/bin/shape.ts'), ...args], { cwd: dir, encoding: 'utf8', timeout: 30_000 });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

const config = (dir: string) => JSON.parse(readFileSync(join(dir, '.agentkit/shape.json'), 'utf8'));

test('init records files over their limit, sorted, and refuses to run twice', () => {
  const dir = repo({
    'src/b.ts': lines(620),
    'src/a.ts': lines(501),
    'src/ok.ts': lines(5),
    'tests/t.rs': lines(1001),
    'README.md': lines(3000),
  });
  const r = shape(dir, 'init');
  assert.equal(r.status, 0, r.out);
  const c = config(dir);
  assert.deepEqual(c.maxLines, { source: 500, test: 1000 });
  assert.deepEqual(Object.keys(c.baseline), ['src/a.ts', 'src/b.ts', 'tests/t.rs']);
  assert.equal(c.baseline['src/b.ts'], 620);
  assert.equal(shape(dir, 'check').status, 0);
  assert.equal(shape(dir, 'init').status, 1);
});

test('line count: no trailing newline adds one; empty file is zero', () => {
  const dir = repo({ 'a.ts': `${'x\n'.repeat(499)}x`, 'b.ts': '' });
  assert.equal(shape(dir, 'init').status, 0);
  assert.deepEqual(config(dir).baseline, {});
  put(dir, 'a.ts', `${'x\n'.repeat(500)}x`);
  const r = shape(dir, 'check');
  assert.equal(r.status, 1);
  assert.match(r.out, /a\.ts: 501 lines \(limit 500\); split it/);
});

test('check reports every violation with its limit; test files use the test limit', () => {
  const dir = repo();
  shape(dir, 'init');
  put(dir, 'src/huge.rs', lines(501));
  put(dir, 'tests/flow.rs', lines(1000));
  put(dir, 'crates/c/tests/races.rs', lines(1001));
  const r = shape(dir, 'check');
  assert.equal(r.status, 1);
  assert.match(r.out, /src\/huge\.rs: 501 lines \(limit 500\); split it/);
  assert.match(r.out, /crates\/c\/tests\/races\.rs: 1001 lines \(limit 1000\)/);
  assert.doesNotMatch(r.out, /tests\/flow\.rs/);
});

test('baseline files may not grow; shrinking prints the tighten hint', () => {
  const dir = repo({ 'src/big.ts': lines(620) });
  shape(dir, 'init');
  put(dir, 'src/big.ts', lines(621));
  const grown = shape(dir, 'check');
  assert.equal(grown.status, 1);
  assert.match(grown.out, /src\/big\.ts: 621 lines, recorded 620; it may not grow/);
  put(dir, 'src/big.ts', lines(600));
  const shrunk = shape(dir, 'check');
  assert.equal(shrunk.status, 0);
  assert.match(shrunk.out, /shape: ok/);
  assert.match(shrunk.out, /run node \.agentkit\/bin\/shape\.ts tighten to record smaller sizes/);
});

test('tighten lowers, drops files within limit or gone, and never raises', () => {
  const dir = repo({ 'src/big.ts': lines(620), 'src/huge.ts': lines(700), 'src/gone.ts': lines(800) });
  shape(dir, 'init');
  put(dir, 'src/big.ts', lines(600));
  put(dir, 'src/huge.ts', lines(400));
  execFileSync('rm', [join(dir, 'src/gone.ts')]);
  assert.equal(shape(dir, 'check').status, 0, 'a missing baseline file is ignored by check');
  assert.equal(shape(dir, 'tighten').status, 0);
  assert.deepEqual(config(dir).baseline, { 'src/big.ts': 600 });
  put(dir, 'src/big.ts', lines(610));
  assert.equal(shape(dir, 'tighten').status, 0);
  assert.deepEqual(config(dir).baseline, { 'src/big.ts': 600 });
});

test('gitignored files and other extensions are not counted; exclude needs a reason', () => {
  const dir = repo({ '.gitignore': 'target/\n', 'target/gen.rs': lines(2000), 'docs/g.md': lines(2000), 'src/gen/s.ts': lines(2000) });
  shape(dir, 'init');
  assert.deepEqual(Object.keys(config(dir).baseline), ['src/gen/s.ts']);
  const c = config(dir);
  c.baseline = {};
  c.exclude = [{ path: 'src/gen/**' }];
  writeFileSync(join(dir, '.agentkit/shape.json'), JSON.stringify(c));
  const bad = shape(dir, 'check');
  assert.equal(bad.status, 1);
  assert.match(bad.out, /reason/);
  c.exclude = [{ path: 'src/gen/**', reason: '' }];
  writeFileSync(join(dir, '.agentkit/shape.json'), JSON.stringify(c));
  assert.equal(shape(dir, 'check').status, 1);
  c.exclude = [{ path: 'src/gen/**', reason: 'generated' }];
  writeFileSync(join(dir, '.agentkit/shape.json'), JSON.stringify(c));
  assert.equal(shape(dir, 'check').status, 0);
});

test('missing config: check passes with a hint, tighten fails; unknown command exits 2', () => {
  const dir = repo();
  const c = shape(dir, 'check');
  assert.equal(c.status, 0);
  assert.match(c.out, /no \.agentkit\/shape\.json; run: node \.agentkit\/bin\/shape\.ts init/);
  assert.equal(shape(dir, 'tighten').status, 1);
  assert.equal(shape(dir, 'bogus').status, 2);
});

function plainDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'shape-nogit-'));
  mkdirSync(join(dir, '.agentkit/bin'), { recursive: true });
  copyFileSync(join(PKG_ROOT, 'kit/bin/shape.ts'), join(dir, '.agentkit/bin/shape.ts'));
  return dir;
}

function commitAll(dir: string): void {
  const git = (...a: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir });
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
}

test('outside a git repository: init writes an empty baseline, check and tighten skip', () => {
  const dir = plainDir();
  put(dir, 'src/big.ts', lines(900));
  const i = shape(dir, 'init');
  assert.equal(i.status, 0, i.out);
  assert.match(i.out, /not a git repository/);
  assert.deepEqual(config(dir).baseline, {});
  const c = shape(dir, 'check');
  assert.equal(c.status, 0, c.out);
  assert.match(c.out, /shape: not a git repository; skipped/);
  const t = shape(dir, 'tighten');
  assert.equal(t.status, 0, t.out);
  assert.match(t.out, /not a git repository/);
});

test('a file name containing a backslash is measured', () => {
  const dir = repo();
  shape(dir, 'init');
  put(dir, 'src\\big.ts', lines(501));
  const r = shape(dir, 'check');
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /big\.ts: 501 lines/);
});

test('directories, symlinks and gitlinks are not measured', () => {
  const dir = repo();
  shape(dir, 'init');
  mkdirSync(join(dir, 'weird.ts'));
  put(dir, 'weird.ts/x.txt', 'x\n');
  symlinkSync('src', join(dir, 'linkdir.ts'));
  put(dir, 'real.ts', lines(3));
  symlinkSync('real.ts', join(dir, 'link.ts'));
  const r = shape(dir, 'check');
  assert.equal(r.status, 0, r.out);
  const sub = mkdtempSync(join(tmpdir(), 'shape-sub-'));
  execFileSync('git', ['init', '-q'], { cwd: sub });
  put(sub, 'a.txt', 'a\n');
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'add', '-A'], { cwd: sub });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'x'], { cwd: sub });
  execFileSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'mod.ts'], { cwd: dir });
  const g = shape(dir, 'check');
  assert.equal(g.status, 0, g.out);
});

test('a tracked config that is deleted fails check and blocks init; untracked keeps the skip', () => {
  const dir = repo({ 'a.ts': lines(2) });
  shape(dir, 'init');
  commitAll(dir);
  unlinkSync(join(dir, '.agentkit/shape.json'));
  const c = shape(dir, 'check');
  assert.equal(c.status, 1);
  assert.match(c.out, /shape: \.agentkit\/shape\.json is tracked but missing; restore it \(git checkout -- \.agentkit\/shape\.json\)/);
  const i = shape(dir, 'init');
  assert.equal(i.status, 1);
  assert.match(i.out, /is tracked but missing|is tracked/);
});

test('init refuses when the config is tracked in HEAD even if present-but-reset', () => {
  const dir = repo({ 'a.ts': lines(2) });
  shape(dir, 'init');
  commitAll(dir);
  unlinkSync(join(dir, '.agentkit/shape.json'));
  assert.equal(shape(dir, 'init').status, 1);
  assert.equal(existsSync(join(dir, '.agentkit/shape.json')), false);
});

test('default include covers jsx, cjs, mts and cts', () => {
  const dir = repo();
  shape(dir, 'init');
  for (const ext of ['jsx', 'cjs', 'mts', 'cts']) put(dir, `src/big.${ext}`, lines(501));
  const r = shape(dir, 'check');
  assert.equal(r.status, 1);
  for (const ext of ['jsx', 'cjs', 'mts', 'cts']) assert.match(r.out, new RegExp(`big\\.${ext}: 501 lines`));
});

test('line endings: CRLF, LF and lone CR each count once', () => {
  const dir = repo();
  shape(dir, 'init');
  put(dir, 'crlf.ts', 'x\r\n'.repeat(501));
  put(dir, 'cr.ts', 'x\r'.repeat(501));
  put(dir, 'mixed.ts', `${'x\r\n'.repeat(250)}${'x\n'.repeat(125)}${'x\r'.repeat(125)}`);
  put(dir, 'tailcr.ts', `${'x\r'.repeat(499)}x`);
  const r = shape(dir, 'check');
  assert.equal(r.status, 1);
  assert.match(r.out, /crlf\.ts: 501 lines/);
  assert.match(r.out, /cr\.ts: 501 lines/);
  assert.doesNotMatch(r.out, /mixed\.ts/);
  assert.doesNotMatch(r.out, /tailcr\.ts/);
  put(dir, 'tailcr.ts', `${'x\r'.repeat(500)}x`);
  assert.match(shape(dir, 'check').out, /tailcr\.ts: 501 lines/);
});
