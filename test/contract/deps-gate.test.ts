// Boundary suite for holes in the offline dependency gate (`deps.ts check`) and the guard.
import assert from 'node:assert/strict';
import { mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { bash, commitAll, decide, deps, json, project, put, run, writeCargo, writeNpm } from './deps-fake.ts';

test('a tarball file name is a local file spec: check and the guard reject it', async () => {
  const dir = await project();
  for (const spec of ['evil.tgz', 'evil-1.0.0.tar.gz', 'evil.tar', 'EVIL.TGZ', 'evil.Tar.Gz']) {
    await writeNpm(dir, { evil: spec }, { evil: '1.0.0' });
    const r = await deps(dir, 'check');
    assert.equal(r.status, 1, spec);
    assert.match(r.stderr, new RegExp(`evil \\(dependencies\\): "${spec.replace(/\./g, '\\.')}" is not a registry package`), spec);
    assert.equal(await bash(dir, `npm i ${spec} --package-lock-only --ignore-scripts`), 'deny', spec);
  }
  await put(dir, 'package.json', json({ name: 'p', dependencies: {} }));
  const edit = await decide(dir, {
    tool_name: 'Edit',
    tool_input: {
      file_path: join(dir, 'package.json'),
      old_string: '"dependencies": {}',
      new_string: '"dependencies": { "evil": "evil.tgz" }',
    },
  });
  assert.equal(edit.decision, 'deny');
  assert.equal(await bash(dir, 'npm i tgz --package-lock-only --ignore-scripts'), 'allow', 'a package named tgz is a registry name');
});

// package.json (and optional workspace) plus a lockfile with the given entries, written verbatim.
async function writeFileLock(
  dir: string,
  direct: Record<string, string>,
  entries: Record<string, Record<string, unknown>>,
  ws?: Record<string, string>,
) {
  const root = { name: 'p', version: '1.0.0', dependencies: direct, ...(ws ? { workspaces: ['packages/*'] } : {}) };
  await put(dir, 'package.json', json(root));
  const packages: Record<string, unknown> = { '': root, ...entries };
  if (ws) {
    await put(dir, 'packages/w/package.json', json({ name: 'w', version: '1.0.0', dependencies: ws }));
    packages['packages/w'] = { name: 'w', version: '1.0.0', dependencies: ws };
    packages['node_modules/w'] = { resolved: 'packages/w', link: true };
  }
  await put(dir, 'package-lock.json', json({ name: 'p', version: '1.0.0', lockfileVersion: 3, requires: true, packages }));
}

const fileEntry = (path: string, extra: Record<string, unknown> = {}) => ({ version: '1.0.0', resolved: `file:${path}`, ...extra });

test('a file: lockfile entry needs a manifest file: spec naming the same path', async () => {
  const dir = await project();
  const fails = async (what: string) => {
    const r = await deps(dir, 'check');
    assert.equal(r.status, 1, what);
    assert.match(r.stderr, /resolved "file:vendor\/[^"]+" is not declared as a file: dependency/, what);
  };
  const passes = async (what: string) => {
    const r = await deps(dir, 'check');
    assert.equal(r.status, 0, `${what}: ${r.stderr}`);
  };

  await writeFileLock(dir, { 'left-pad': '^1.3.0' }, { 'node_modules/left-pad': fileEntry('vendor/left-pad-1.3.0.tgz') });
  await fails('registry range resolved to a committed tarball');

  await writeFileLock(dir, { local: 'file:vendor/local.tgz' }, { 'node_modules/local': fileEntry('vendor/local.tgz') });
  await passes('declared file: dependency');

  await writeFileLock(dir, { local: 'file:vendor/local.tgz' }, { 'node_modules/local': fileEntry('vendor/other.tgz') });
  await fails('declared with another path');

  await writeFileLock(dir, {}, { 'node_modules/wlocal': fileEntry('vendor/w.tgz') }, { wlocal: 'file:../../vendor/w.tgz' });
  await passes('workspace file: dependency, relative to the workspace');

  await writeFileLock(
    dir,
    { local: 'file:vendor/local.tgz' },
    {
      'node_modules/local': fileEntry('vendor/local.tgz', { dependencies: { inner: 'file:vendor/inner.tgz' } }),
      'node_modules/inner': fileEntry('vendor/inner.tgz'),
    },
  );
  await passes('dependency of a local package declared the same way');

  await writeFileLock(
    dir,
    { local: 'file:vendor/local.tgz' },
    { 'node_modules/local': fileEntry('vendor/local.tgz'), 'node_modules/sneaky': fileEntry('vendor/sneaky.tgz') },
  );
  await fails('undeclared file: entry');
});

test('a [__proto__] table in a workspace member does not hide a git dependency', async () => {
  const dir = await project();
  await put(dir, 'Cargo.toml', '[workspace]\nmembers = ["crates/*"]\n');
  await put(
    dir,
    'crates/a/Cargo.toml',
    '[package]\nname = "a"\nversion = "0.1.0"\n\n[__proto__]\nworkspace = true\n\n[dependencies]\nrand = { git = "https://github.com/someone/rand" }\n',
  );
  await put(dir, 'Cargo.lock', 'version = 4\n\n[[package]]\nname = "a"\nversion = "0.1.0"\n');
  const r = await deps(dir, 'check');
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /rand \(crates\/a\/Cargo\.toml dependencies\): git source/);
});

test('a tracked nested manifest with dependencies outside the workspace fails check', async () => {
  const dir = await project();
  await writeNpm(dir, {}, {});
  const manifest = json({ name: 'x', dependencies: { 'left-pad': '^1.3.0' } });
  await put(dir, 'tools/x/package.json', manifest);
  const untracked = await deps(dir, 'check');
  assert.equal(untracked.status, 0, `untracked manifests are not checked: ${untracked.stderr}`);

  commitAll(dir);
  const r = await deps(dir, 'check');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /tools\/x\/package\.json: not covered by the root lockfile; add it to the workspace/);

  await rm(join(dir, 'tools'), { recursive: true });
  for (const rel of [
    'test/a/package.json',
    'tests/b/package.json',
    'x/fixtures/c/package.json',
    'x/__fixtures__/d/package.json',
    'node_modules/e/package.json',
    'docs/package.json',
  ]) {
    await put(dir, rel, rel === 'docs/package.json' ? json({ name: 'docs', scripts: {} }) : manifest);
  }
  commitAll(dir);
  const skipped = await deps(dir, 'check');
  assert.equal(skipped.status, 0, skipped.stderr);

  await put(dir, 'package.json', json({ name: 'p', version: '1.0.0', workspaces: ['tools/*'] }));
  await put(dir, 'tools/x/package.json', manifest);
  await put(
    dir,
    'package-lock.json',
    json({
      name: 'p',
      lockfileVersion: 3,
      packages: {
        '': { name: 'p', version: '1.0.0', workspaces: ['tools/*'] },
        'tools/x': { name: 'x', dependencies: { 'left-pad': '^1.3.0' } },
        'node_modules/x': { resolved: 'tools/x', link: true },
        'node_modules/left-pad': {
          version: '1.3.0',
          resolved: 'https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz',
          integrity: `sha512-${'A'.repeat(86)}==`,
        },
      },
    }),
  );
  commitAll(dir);
  const member = await deps(dir, 'check');
  assert.equal(member.status, 0, member.stderr);

  await rm(join(dir, '.git'), { recursive: true });
  await put(dir, 'other/package.json', manifest);
  const noGit = await deps(dir, 'check');
  assert.equal(noGit.status, 0, `outside a git repository the check is skipped: ${noGit.stderr}`);
});

test('a tracked crate outside the Cargo workspace fails check; path dependencies are covered', async () => {
  const dir = await project();
  await writeCargo(dir, {}, {});
  await put(dir, 'Cargo.toml', '[package]\nname = "app"\nversion = "0.1.0"\n\n[dependencies]\nlocal = { path = "crates/local" }\n');
  await put(dir, 'crates/local/Cargo.toml', '[package]\nname = "local"\nversion = "0.1.0"\n\n[dependencies]\nserde = "1"\n');
  await put(
    dir,
    'Cargo.lock',
    'version = 4\n\n[[package]]\nname = "app"\nversion = "0.1.0"\n\n[[package]]\nname = "local"\nversion = "0.1.0"\n',
  );
  await put(dir, 'crates/stray/Cargo.toml', '[package]\nname = "stray"\nversion = "0.1.0"\n\n[dependencies]\nrand = "0.8"\n');
  commitAll(dir);
  const r = await deps(dir, 'check');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /crates\/stray\/Cargo\.toml: not covered by the root lockfile; add it to the workspace/);
  assert.doesNotMatch(r.stderr, /crates\/local/);
});

test('the tarball suffix decides first: semver-looking specs that end in a tarball name are local files', async () => {
  const dir = await project();
  for (const spec of [
    '1.0.0-evil.tgz',
    '^1.0.0-evil.tgz',
    '1.0.0+evil.tar',
    '1.x || 1.0.0-x.tgz',
    'workspace:evil.tgz',
    'link:vendor/evil.tgz',
  ]) {
    await writeNpm(dir, { evil: spec }, { evil: '1.0.0' });
    const r = await deps(dir, 'check');
    assert.equal(r.status, 1, spec);
    assert.match(r.stderr, /evil \(dependencies\): ".*" is not a registry package/, spec);
    assert.equal(await bash(dir, `npm i 'evil@${spec}' --package-lock-only --ignore-scripts`), 'deny', spec);
    await put(dir, 'package.json', json({ name: 'p', dependencies: {} }));
    const edit = await decide(dir, {
      tool_name: 'Edit',
      tool_input: {
        file_path: join(dir, 'package.json'),
        old_string: '"dependencies": {}',
        new_string: `"dependencies": { "evil": ${JSON.stringify(spec)} }`,
      },
    });
    assert.equal(edit.decision, 'deny', spec);
  }
});

async function writeLinks(dir: string, root: Record<string, unknown>, entries: Record<string, unknown>) {
  await put(dir, 'package.json', json({ name: 'p', version: '1.0.0', ...root }));
  await put(
    dir,
    'package-lock.json',
    json({ name: 'p', lockfileVersion: 3, packages: { '': { name: 'p', version: '1.0.0', ...root }, ...entries } }),
  );
}

test('a link entry must target a declared workspace or local package of the same name', async () => {
  const dir = await project();
  await put(dir, 'packages/w/package.json', json({ name: 'w', version: '1.0.0' }));
  await put(dir, 'libs/local/package.json', json({ name: 'local', version: '1.0.0' }));
  await put(dir, 'vendor/node_modules/demo-dep/package.json', json({ name: 'demo-dep', version: '1.0.0' }));
  const ws = { workspaces: ['packages/*'] };
  const wsEntry = { 'packages/w': { name: 'w', version: '1.0.0' } };
  const registryEntry = {
    version: '1.0.0',
    resolved: 'https://registry.npmjs.org/demo-dep/-/demo-dep-1.0.0.tgz',
    integrity: `sha512-${'A'.repeat(86)}==`,
  };
  const check = async (what: string, root: Record<string, unknown>, entries: Record<string, unknown>, ok: boolean, re?: RegExp) => {
    await writeLinks(dir, root, entries);
    const r = await deps(dir, 'check');
    assert.equal(r.status, ok ? 0 : 1, `${what}: ${r.stderr}`);
    if (re) assert.match(r.stderr, re, what);
  };

  await check('workspace link', ws, { ...wsEntry, 'node_modules/w': { resolved: 'packages/w', link: true } }, true);
  await check(
    'file: directory link',
    { dependencies: { local: 'file:libs/local' } },
    { 'libs/local': { name: 'local', version: '1.0.0' }, 'node_modules/local': { resolved: 'libs/local', link: true } },
    true,
  );
  await check(
    'registry dependency replaced through a URL-looking link',
    { dependencies: { 'demo-dep': '^1.0.0' } },
    { 'node_modules/demo-dep': { resolved: 'https://registry.npmjs.org/../../vendor/node_modules/demo-dep', link: true } },
    false,
    /node_modules\/demo-dep: link target .* is not a declared workspace or local package/,
  );
  await check(
    'link to an undeclared directory',
    ws,
    { ...wsEntry, 'node_modules/w': { resolved: 'libs/local', link: true } },
    false,
    /link target/,
  );
  await check(
    'link under another name',
    ws,
    { ...wsEntry, 'node_modules/other': { resolved: 'packages/w', link: true } },
    false,
    /node_modules\/other: link name other is not the package name w/,
  );
  await check(
    'node_modules under an undeclared directory',
    ws,
    { ...wsEntry, 'vendor/node_modules/demo-dep': registryEntry },
    false,
    /vendor\/node_modules\/demo-dep: node_modules outside the root, a workspace or a declared local package/,
  );
});

test('check rejects a manifest or lockfile that is a symbolic link', async () => {
  for (const rel of ['package.json', 'package-lock.json', 'Cargo.toml', 'Cargo.lock', 'packages/w/package.json']) {
    const dir = await project();
    await put(dir, 'package.json', json({ name: 'p', version: '1.0.0', workspaces: ['packages/*'] }));
    await put(dir, 'packages/w/package.json', json({ name: 'w', version: '1.0.0' }));
    await put(
      dir,
      'package-lock.json',
      json({
        name: 'p',
        lockfileVersion: 3,
        packages: {
          '': { name: 'p', version: '1.0.0', workspaces: ['packages/*'] },
          'packages/w': { name: 'w', version: '1.0.0' },
          'node_modules/w': { resolved: 'packages/w', link: true },
        },
      }),
    );
    if (rel.startsWith('Cargo')) await writeCargo(dir, {}, {});
    assert.equal((await deps(dir, 'check')).status, 0, `${rel}: regular files pass`);
    const real = join(dir, 'elsewhere', rel.replaceAll('/', '-'));
    await mkdir(dirname(real), { recursive: true });
    await rename(join(dir, rel), real);
    await symlink(real, join(dir, rel));
    const r = await deps(dir, 'check');
    assert.equal(r.status, 1, rel);
    assert.match(r.stderr, new RegExp(`${rel.replace(/[./]/g, (c) => `\\${c}`)}: is a symbolic link`), rel);
  }
});

test('nested manifest coverage runs without a root manifest, in check and the hooks', async () => {
  const dir = await project();
  await put(dir, 'tools/x/package.json', json({ name: 'x', dependencies: { 'left-pad': '^1.3.0' } }));
  commitAll(dir);
  const r = await deps(dir, 'check');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /tools\/x\/package\.json: not covered by the root lockfile/);
  await writeFile(join(dir, 'verbs/fmt'), '#!/bin/sh\nexit 0\n');
  await writeFile(join(dir, 'verbs/check'), '#!/bin/sh\nexit 0\n');
  const commit = await run(join(dir, '.githooks/pre-commit'), [], { cwd: dir, env: { CLAUDE_PROJECT_DIR: dir } });
  assert.equal(commit.status, 1, commit.stderr);
  assert.match(commit.stderr, /tools\/x\/package\.json/);
  const ci = await readFile(join(dir, '.github/workflows/agentkit.yml'), 'utf8');
  const step = ci.slice(ci.indexOf('- name: dependency policy'), ci.indexOf('- name: code shape'));
  assert.doesNotMatch(step, /-f package\.json/, 'the CI check does not wait for a root manifest');
  assert.match(step, /node \.agentkit\/bin\/deps\.ts check/);
});
