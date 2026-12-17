// Boundary suite for which declared dependencies rule 5 sees: registry packages declared by the root, its
// workspaces and its local packages; never workspace siblings or local packages themselves.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { audit, CKSUM, CRATES_IO, commitAll, deps, json, lockEntry, project, put } from './deps-fake.ts';

const lockfile = (root: Record<string, unknown>, packages: Record<string, unknown>) =>
  json({ name: 'p', lockfileVersion: 3, packages: { '': { name: 'p', version: '1.0.0', ...root }, ...packages } });

test('rule 5 skips a workspace sibling declared with a registry range', async () => {
  const dir = await project();
  const sha = commitAll(dir);
  const root = { workspaces: ['packages/*'] };
  await put(dir, 'package.json', json({ name: 'p', version: '1.0.0', ...root }));
  await put(dir, 'packages/a/package.json', json({ name: 'a', version: '1.0.0', dependencies: { b: '^1.0.0' } }));
  await put(dir, 'packages/b/package.json', json({ name: 'b', version: '1.0.0' }));
  await put(
    dir,
    'package-lock.json',
    lockfile(root, {
      'packages/a': { name: 'a', version: '1.0.0', dependencies: { b: '^1.0.0' } },
      'packages/b': { name: 'b', version: '1.0.0' },
      'node_modules/a': { resolved: 'packages/a', link: true },
      'node_modules/b': { resolved: 'packages/b', link: true },
    }),
  );
  const r = await audit(dir, { absent: ['a', 'b'] }, { AGENTKIT_BASE: sha });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /rule 5/);
});

test('rule 5 sees registry packages declared by a local file: package', async () => {
  const dir = await project();
  const sha = commitAll(dir);
  const root = { dependencies: { local: 'file:libs/local' } };
  await put(dir, 'package.json', json({ name: 'p', version: '1.0.0', ...root }));
  await put(dir, 'libs/local/package.json', json({ name: 'local', version: '1.0.0', dependencies: { lodahs: '^1.0.0' } }));
  await put(
    dir,
    'package-lock.json',
    lockfile(root, {
      'libs/local': { name: 'local', version: '1.0.0', dependencies: { lodahs: '^1.0.0' } },
      'node_modules/local': { resolved: 'libs/local', link: true },
      'node_modules/lodahs': lockEntry('lodahs', '1.0.0'),
    }),
  );
  const r = await audit(dir, { downloads: { lodahs: 12 } }, { AGENTKIT_BASE: sha });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /rule 5: lodahs: new dependency first published/);
  assert.doesNotMatch(r.stderr, /rule 5: local\b/);
});

test('rule 5 sees crates declared by an in-repo path dependency', async () => {
  const dir = await project();
  const sha = commitAll(dir);
  await put(dir, 'Cargo.toml', '[package]\nname = "app"\nversion = "0.1.0"\n\n[dependencies]\nlocal = { path = "crates/local" }\n');
  await put(dir, 'crates/local/Cargo.toml', '[package]\nname = "local"\nversion = "0.1.0"\n\n[dependencies]\nserdee = "1"\n');
  await put(
    dir,
    'Cargo.lock',
    `version = 4\n\n[[package]]\nname = "app"\nversion = "0.1.0"\n\n[[package]]\nname = "local"\nversion = "0.1.0"\n\n[[package]]\nname = "serdee"\nversion = "1.0.0"\nsource = "${CRATES_IO}"\nchecksum = "${CKSUM}"\n`,
  );
  const r = await audit(dir, { crates: { serdee: { downloads: 40, versions: { '1.0.0': {} } } } }, { AGENTKIT_BASE: sha });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /rule 5: serdee \(crate\): new dependency/);
});

test('rule 5 finds a package that a nested local package loads from a parent node_modules', async () => {
  const dir = await project();
  const sha = commitAll(dir);
  const root = { workspaces: ['packages/*'] };
  const local = { name: 'local', version: '1.0.0', dependencies: { lodahs: '^1.0.0' } };
  const a = { name: 'a', version: '1.0.0', dependencies: { local: 'file:libs/local' } };
  await put(dir, 'package.json', json({ name: 'p', version: '1.0.0', ...root }));
  await put(dir, 'packages/a/package.json', json(a));
  await put(dir, 'packages/a/libs/local/package.json', json(local));
  await put(
    dir,
    'package-lock.json',
    lockfile(root, {
      'packages/a': a,
      'packages/a/libs/local': local,
      'node_modules/a': { resolved: 'packages/a', link: true },
      'packages/a/node_modules/local': { resolved: 'packages/a/libs/local', link: true },
      'packages/a/node_modules/lodahs': lockEntry('lodahs', '1.0.0'),
    }),
  );
  const r = await audit(dir, { downloads: { lodahs: 12 } }, { AGENTKIT_BASE: sha });
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /rule 5: lodahs: new dependency first published/);
});

test('check rejects a crate inherited from a workspace other than the root', async () => {
  const dir = await project();
  const inherit = '[package]\nname = "local"\nversion = "0.1.0"\n\n[dependencies]\nserdee.workspace = true\n';
  const locked = (name: string, extra = '') => `\n[[package]]\nname = "${name}"\nversion = "1.0.0"\n${extra}`;
  const lock = `version = 4\n${locked('app')}${locked('local')}${locked('serdee', `source = "${CRATES_IO}"\nchecksum = "${CKSUM}"\n`)}`;
  const app = '[package]\nname = "app"\nversion = "1.0.0"\n\n[dependencies]\nlocal = { path = "tests/other/local" }\n';
  await put(dir, 'Cargo.toml', app);
  await put(dir, 'tests/other/Cargo.toml', '[workspace]\nmembers = ["local"]\n\n[workspace.dependencies]\nserdee = "1"\n');
  await put(dir, 'tests/other/local/Cargo.toml', inherit);
  await put(dir, 'Cargo.lock', lock);
  const foreign = await deps(dir, 'check');
  assert.equal(foreign.status, 1, foreign.stdout);
  assert.match(foreign.stderr, /serdee \(tests\/other\/local\/Cargo\.toml\): inherited from a workspace other than the root/);

  await put(dir, 'Cargo.toml', `${app}\n[workspace]\nmembers = ["tests/other/local"]\n\n[workspace.dependencies]\nserdee = "1"\n`);
  const own = await deps(dir, 'check');
  assert.equal(own.status, 0, own.stderr);
});
