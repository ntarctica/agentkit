// Boundary suite for holes in the offline dependency gate (`deps.ts check`) and the guard.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { bash, decide, deps, json, project, put, writeNpm } from './deps-fake.ts';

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
