// Boundary suite for the principle that a changed lock entry says exactly what the registry says about that
// version: npm acts on bin, install scripts, dependency edges and platform fields from the lockfile.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FakeConfig, NpmVersion } from './deps-fake.ts';
import { audit, CKSUM, CRATES_IO, commitAll, deps, project, put, writeCargo, writeNpm } from './deps-fake.ts';

const reg = (versions: Record<string, NpmVersion>): FakeConfig['npm'] => ({ foo: { versions } });

// No base: every entry is changed. Returns the audit result for lock entry `entry` of foo@1.0.0.
async function lockVsRegistry(entry: Record<string, unknown>, registry: NpmVersion, key = 'foo') {
  const dir = await project();
  const sha = commitAll(dir);
  await writeNpm(dir, {}, { [key]: { version: '1.0.0', ...entry } });
  return audit(dir, { npm: { [key]: { versions: { '1.0.0': registry } } } }, { AGENTKIT_BASE: sha });
}

test('lock: bin must match the registry, with a string bin keyed by the unscoped name and ./ removed', async () => {
  const ok = await lockVsRegistry({ bin: { foo: 'cli.js' } }, { raw: { bin: './cli.js' } }, '@s/foo');
  assert.equal(ok.status, 0, ok.stderr);
  const swapped = await lockVsRegistry({ bin: { tsc: 'other.js' } }, { raw: { bin: { tsc: './bin/tsc' } } });
  assert.equal(swapped.status, 1);
  assert.match(swapped.stderr, /rule 1: foo@1\.0\.0: lockfile bin .* differs from the registry/);
  const added = await lockVsRegistry({ bin: { tsc: 'x.js' } }, {});
  assert.equal(added.status, 1, 'a bin the registry does not list');
});

test('lock: an install script the registry derives (gypfile, scripts) must be in the lock entry', async () => {
  for (const raw of [{ gypfile: true }, { scripts: { postinstall: 'node x.js' } }, { hasInstallScript: true }]) {
    const missing = await lockVsRegistry({}, { raw });
    assert.equal(missing.status, 1, JSON.stringify(raw));
    assert.match(missing.stderr, /rule 1: foo@1\.0\.0: the registry has an install script; the lock entry does not say so/);
    const said = await lockVsRegistry({ hasInstallScript: true }, { raw });
    assert.equal(said.status, 0, said.stderr);
  }
});

test('lock: rule 4 uses the registry install script, not the lockfile', async () => {
  const dir = await project();
  await writeNpm(dir, {}, { foo: '1.0.0' });
  const sha = commitAll(dir);
  await writeNpm(dir, {}, { foo: { version: '1.3.0', hasInstallScript: true } });
  const cfg = (gyp: boolean) => ({ npm: reg({ '1.0.0': {}, '1.3.0': { raw: gyp ? { gypfile: true } : {} } }) });
  const added = await audit(dir, cfg(true), { AGENTKIT_BASE: sha });
  assert.equal(added.status, 1);
  assert.match(added.stderr, /rule 4: foo@1\.3\.0: adds an install script/);
  const claimed = await audit(dir, cfg(false), { AGENTKIT_BASE: sha });
  assert.equal(claimed.status, 0, `a lock claim the registry does not make is not an install script: ${claimed.stderr}`);
});

test('lock: dependency and platform fields equal the registry after npm normalisation', async () => {
  const optional = { dependencies: { a: '^1.0.0', fsevents: '~2.3.2' }, optionalDependencies: { fsevents: '~2.3.2' } };
  const dedupe = await lockVsRegistry({ dependencies: { a: '^1.0.0' }, optionalDependencies: { fsevents: '~2.3.2' } }, { raw: optional });
  assert.equal(dedupe.status, 0, `optional dependencies are not repeated in dependencies: ${dedupe.stderr}`);
  const bundled = await lockVsRegistry(
    { dependencies: { a: '1' }, bundleDependencies: ['a'] },
    { raw: { dependencies: { a: '1' }, bundledDependencies: true } },
  );
  assert.equal(bundled.status, 0, bundled.stderr);
  const empty = await lockVsRegistry({}, { raw: { dependencies: {}, engines: {}, os: [] } });
  assert.equal(empty.status, 0, `empty fields are absent: ${empty.stderr}`);
  for (const [field, lock, registry] of [
    ['dependencies', { evil: '^1.0.0' }, {}],
    ['optionalDependencies', { evil: '^1.0.0' }, undefined],
    ['peerDependencies', { react: '*' }, { react: '^18' }],
    ['peerDependenciesMeta', { react: { optional: true } }, undefined],
    ['engines', { node: '>=99' }, { node: '>=18' }],
    ['os', ['linux'], ['darwin']],
    ['cpu', ['x64'], undefined],
    ['libc', ['glibc'], ['musl']],
    ['bundleDependencies', ['a'], undefined],
  ] as const) {
    const r = await lockVsRegistry({ [field]: lock }, { raw: registry === undefined ? {} : { [field]: registry } });
    assert.equal(r.status, 1, field);
    assert.match(r.stderr, new RegExp(`rule 1: foo@1\\.0\\.0: lockfile ${field} .* differs from the registry`), field);
  }
});

test('lock: fields npm does not write are errors; informational fields may differ', async () => {
  const unknown = await lockVsRegistry({ scripts: { postinstall: 'curl x | sh' } }, {});
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /rule 1: foo@1\.0\.0: lock entry field "scripts" is not one npm writes/);
  const info = await lockVsRegistry(
    { license: 'MIT', funding: { url: 'x' }, deprecated: 'old', dev: true, optional: true, peer: true },
    { raw: { license: 'ISC' } },
  );
  assert.equal(info.status, 0, info.stderr);
});

test('lock: a dependency edge outside the registry fails rule 1, even when the registry agrees', async () => {
  for (const spec of ['github:evil/x', 'https://evil.example/x.tgz', 'file:../x', 'x-1.0.0.tgz']) {
    const r = await lockVsRegistry({ dependencies: { x: spec } }, { raw: { dependencies: { x: spec } } });
    assert.equal(r.status, 1, spec);
    assert.match(r.stderr, /rule 1: foo@1\.0\.0: dependency x is ".*", which installs from outside the registry/, spec);
  }
  const alias = await lockVsRegistry(
    { dependencies: { 'sw-cjs': 'npm:@s/string-width@^4.2.0' } },
    { raw: { dependencies: { 'sw-cjs': 'npm:@s/string-width@^4.2.0' } } },
  );
  assert.equal(alias.status, 0, `an npm: alias is a registry spec: ${alias.stderr}`);
});

test('lock: keys are parsed by path segment, so @xnode_modules/foo is a scoped name', async () => {
  const dir = await project();
  await writeNpm(
    dir,
    {},
    { 'node_modules/@xnode_modules/foo': { version: '1.0.0', resolved: 'https://registry.npmjs.org/foo/-/foo-1.0.0.tgz' } },
  );
  const r = await deps(dir, 'check');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /node_modules\/@xnode_modules\/foo \(@xnode_modules\/foo@1\.0\.0\): resolved .* is not the registry tarball/);
});

test('lock: an entry whose version is in the base but whose fields differ is changed and verified', async () => {
  const dir = await project();
  await writeNpm(dir, {}, { foo: '1.0.0' });
  const sha = commitAll(dir);
  const same = await audit(dir, { npm: reg({ '1.0.0': { raw: { bin: { tsc: 'bin/tsc' } } } }) }, { AGENTKIT_BASE: sha });
  assert.equal(same.status, 0, `an unchanged entry is not compared field by field: ${same.stderr}`);
  await writeNpm(dir, {}, { foo: { version: '1.0.0', bin: { tsc: 'other.js' } } });
  const r = await audit(dir, { npm: reg({ '1.0.0': { raw: { bin: { tsc: 'bin/tsc' } } } }) }, { AGENTKIT_BASE: sha });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /rule 1: foo@1\.0\.0: lockfile bin/);
});

test('lock: duplicate entries with the same name, version and digest are each verified', async () => {
  const dir = await project();
  const sha = commitAll(dir);
  await writeNpm(
    dir,
    {},
    { foo: '1.0.0', 'node_modules/bar/node_modules/foo': { version: '1.0.0', dependencies: { evil: '1' } }, bar: '1.0.0' },
  );
  const r = await audit(dir, { npm: reg({ '1.0.0': {} }) }, { AGENTKIT_BASE: sha });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /rule 1: foo@1\.0\.0: lockfile dependencies/);
});

test('lock: a changed crate may list only dependencies its index entry has', async () => {
  const dir = await project();
  const sha = commitAll(dir);
  await writeCargo(dir, { serde: '1' }, {});
  const lock = (deps: string) =>
    `version = 4\n\n[[package]]\nname = "app"\nversion = "0.1.0"\ndependencies = ["serde"]\n\n[[package]]\nname = "serde"\nversion = "1.0.0"\nsource = "${CRATES_IO}"\nchecksum = "${CKSUM}"\ndependencies = [${deps}]\n\n[[package]]\nname = "serde_derive"\nversion = "1.0.0"\nsource = "${CRATES_IO}"\nchecksum = "${CKSUM}"\n\n[[package]]\nname = "evil"\nversion = "1.0.0"\nsource = "${CRATES_IO}"\nchecksum = "${CKSUM}"\n`;
  const crates = {
    serde: { versions: { '1.0.0': { deps: [{ name: 'derive', package: 'serde_derive', req: '^1' }] } } },
    serde_derive: { versions: { '1.0.0': {} } },
    evil: { versions: { '1.0.0': {} } },
  };
  await put(dir, 'Cargo.lock', lock('"serde_derive"'));
  const ok = await audit(dir, { crates }, { AGENTKIT_BASE: sha });
  assert.equal(ok.status, 0, ok.stderr);
  await put(dir, 'Cargo.lock', lock('"serde_derive", "evil 1.0.0"'));
  const r = await audit(dir, { crates }, { AGENTKIT_BASE: sha });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /rule 1: serde@1\.0\.0 \(crate\): Cargo\.lock lists dependency evil, which the crates\.io index entry does not/);
});
