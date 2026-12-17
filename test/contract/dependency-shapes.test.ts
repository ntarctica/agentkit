// The exact shapes a dependency-only change may take. Everything else goes to a person, with the reason.
// Each rule has its nearest accepted and rejected shapes; the bypasses a review found come first.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BUMP,
  CARGO_LOCK,
  CRATES,
  cargoLock,
  checksum,
  entry,
  json,
  LOCK,
  LOCK_BUMP,
  LOCK_REFRESH,
  lock,
  PKG,
  pkg,
  rootEntry,
  sri,
} from './dependency-fixtures.ts';

type Json = Record<string, unknown>;
// biome-ignore lint/suspicious/noExplicitAny: module surface added by this change
const rules = (): Promise<any> => import('../../src/github/depchange.ts');

const npmSpec = async (spec: string) =>
  (await rules()).manifestProblem('package.json', pkg(), pkg({ dependencies: { leftpad: spec, express: '^4.18.0' } }));
const CARGO = '[package]\nname = "shop"\nversion = "0.1.0"\n\n[dependencies]\nserde = "1.0.100"\n';
const cargoSpec = async (spec: string) => (await rules()).manifestProblem('Cargo.toml', CARGO, CARGO.replace('"1.0.100"', spec));

// Head content for the reads a lockfile check makes (root and workspace manifests).
const reader = (head: Record<string, string>) => async (path: string, side: string) => {
  if (side !== 'head' || head[path] === undefined) throw new Error(`no ${path} at ${side}`);
  return head[path];
};
const npmLock = async (before: string, after: string, head: Record<string, string> = { 'package.json': BUMP }) =>
  (await rules()).npmLockProblem(before, after, reader(head));
const cargoLockProblem = async (before: string, after: string) => (await rules()).cargoLockProblem(before, after);

const withPackages = (text: string, edit: (packages: Json) => void) => {
  const doc = JSON.parse(text);
  edit(doc.packages);
  return json(doc);
};

// ---- bypasses found in review ----

test('bypass: semver ranges that npm reads as tarball file names are not registry specs', async () => {
  for (const spec of ['1.0.0-evil.tgz', '^1.0.0-evil.tgz', '1.0.0+evil.tar', '1.x || 1.0.0-x.tgz']) {
    assert.match(String(await npmSpec(spec)), /leftpad is not a registry spec/, spec);
  }
});

test('bypass: a link entry that resolves through the registry URL into a vendored folder is not exempt', async () => {
  const head = withPackages(LOCK, (p) => {
    p['node_modules/demo-dep'] = { link: true, resolved: 'https://registry.npmjs.org/../../vendor/node_modules/demo-dep' };
    p['vendor/node_modules/demo-dep'] = { version: '1.0.0' };
  });
  assert.match(String(await npmLock(LOCK, head, { 'package.json': pkg() })), /demo-dep/);
  const linkOnly = withPackages(LOCK, (p) => {
    p['node_modules/demo-dep'] = { ...entry('demo-dep', '1.0.0'), link: true };
  });
  assert.match(String(await npmLock(LOCK, linkOnly, { 'package.json': pkg() })), /node_modules\/demo-dep: .*link/);
  const vendorOnly = withPackages(LOCK, (p) => {
    p['vendor/node_modules/demo-dep'] = entry('demo-dep', '1.0.0');
  });
  assert.match(String(await npmLock(LOCK, vendorOnly, { 'package.json': pkg() })), /vendor\/node_modules\/demo-dep/);
});

// ---- rule 1: npm specs ----

test('rule 1: an npm spec is an exact version with an optional ^ or ~, nothing else', async () => {
  for (const spec of ['1.2.3', '^1.2.3', '~0.0.1', '^10.20.30']) assert.equal(await npmSpec(spec), null, spec);
  const rejected = [
    '1.2',
    '^1.2',
    '1.x',
    '*',
    '',
    'latest',
    '>=1.2.3',
    '1.2.3 - 2.0.0',
    '^1.2.3 || ^2.0.0',
    '1.2.3-rc.1',
    '1.2.3+b',
    'v1.2.3',
  ];
  for (const spec of [...rejected, '=1.2.3', ' 1.2.3', '^^1.2.3', 'evil.tgz', 'file:evil', 'npm:evil@1.2.3', 'x/evil']) {
    assert.match(String(await npmSpec(spec)), /leftpad is not a registry spec/, JSON.stringify(spec));
  }
});

// ---- rule 2: Cargo specs ----

test('rule 2: a Cargo spec is a version with ^, ~ or =, as a string or the version key', async () => {
  const accepted = [
    '"1"',
    '"1.2"',
    '"1.2.3"',
    '"^1.2"',
    '"~1.2.3"',
    '"=1.2.3"',
    '{ version = "1.0" }',
    '{ version = "1", features = ["derive"], optional = true, default-features = false }',
    '{ version = "1", default_features = false }',
    '{ workspace = true }',
    '{ workspace = true, features = ["derive"] }',
  ];
  for (const spec of accepted) assert.equal(await cargoSpec(spec), null, spec);
  const rejected = [
    '">=1"',
    '"1.*"',
    '"*"',
    '"1.2.3-alpha"',
    '"1.2.3.4"',
    '"1, <2"',
    '{ git = "https://github.com/x/serde" }',
    '{ path = "../serde" }',
    '{ version = "1", registry = "evil" }',
    '{ version = "1", package = "evil" }',
    '{ version = ">=1" }',
    '{ features = ["derive"] }',
    '{ workspace = false }',
  ];
  for (const spec of rejected) assert.match(String(await cargoSpec(spec)), /serde is not a registry spec/, spec);
});

// ---- rule 3: package-lock.json ----

test('rule 3: a version bump, a new plain dependency and a removed entry are accepted', async () => {
  assert.equal(await npmLock(LOCK, LOCK_BUMP), null);
  assert.equal(await npmLock(LOCK, LOCK_REFRESH, { 'package.json': pkg() }), null);
  const added = pkg({ dependencies: { ...PKG.dependencies, '@scope/newdep': '^2.0.0' } });
  const head = lock({ 'node_modules/@scope/newdep': entry('@scope/newdep', '2.0.0', { license: 'MIT' }) }, added);
  assert.equal(await npmLock(LOCK, head, { 'package.json': added }), null);
  const nested = lock({ 'node_modules/express/node_modules/leftpad': entry('leftpad', '0.9.0', { dev: true }) });
  assert.equal(await npmLock(LOCK, nested, { 'package.json': pkg() }), null);
  const removed = withPackages(LOCK, (p) => {
    delete p['node_modules/express'];
  });
  assert.equal(await npmLock(LOCK, removed, { 'package.json': pkg() }), null);
});

test('rule 3: lockfileVersion 3 at base and head, other top-level fields unchanged', async () => {
  const v2 = (text: string) => json({ ...JSON.parse(text), lockfileVersion: 2 });
  assert.match(String(await npmLock(v2(LOCK), v2(LOCK_BUMP))), /lockfileVersion/);
  assert.match(String(await npmLock(LOCK, v2(LOCK_BUMP))), /lockfileVersion/);
  assert.match(String(await npmLock(LOCK, json({ ...JSON.parse(LOCK_BUMP), name: 'other' }))), /packages/);
});

test('rule 3: keys are node_modules paths of valid names, at the root or in a declared workspace', async () => {
  const ws = pkg({ workspaces: ['packages/*'] });
  const base = lock({ 'packages/a': { name: 'a', version: '1.0.0', dependencies: { leftpad: '^1.0.0' } } }, ws);
  const head = (key: string) =>
    withPackages(base, (p) => {
      p[key] = entry('leftpad', '1.0.0');
    });
  const files = { 'package.json': ws, 'packages/a/package.json': json({ name: 'a', dependencies: { leftpad: '^1.0.0' } }) };
  assert.equal(await npmLock(base, head('packages/a/node_modules/leftpad'), files), null);
  assert.match(String(await npmLock(base, head('packages/b/node_modules/leftpad'), files)), /packages\/b/);
  assert.match(String(await npmLock(base, head('packages/a/node_modules/leftpad'), { ...files, 'package.json': pkg() })), /packages\/a/);
  for (const key of [
    'node_modules/.bin',
    'node_modules/../evil',
    'node_modules/Evil Name',
    'evil/node_modules/leftpad',
    'leftpad',
    'node_modules/@x',
  ]) {
    assert.match(String(await npmLock(base, head(key), files)), /is not a dependency path|is not a declared workspace/, key);
  }
});

test('rule 3: entries have only listed fields, a strict version, the registry tarball and one sha512', async () => {
  const head = (e: Json) => lock({ 'node_modules/leftpad': e }, BUMP);
  const good = entry('leftpad', '1.1.0');
  assert.equal(
    await npmLock(LOCK, head({ ...good, engines: { node: '>=18' }, bin: { lp: 'cli.js' }, funding: 'x', deprecated: 'old' })),
    null,
  );
  const bad: Array<[Json, RegExp]> = [
    [{ ...good, link: true }, /link/],
    [{ ...good, name: 'leftpad' }, /name/],
    [{ ...good, inBundle: true }, /inBundle/],
    [{ ...good, bundleDependencies: ['x'] }, /bundleDependencies/],
    [{ ...good, version: '1.1' }, /version/],
    [entry('leftpad', '1.1.0+evil'), /version/],
    [{ ...good, resolved: 'https://registry.npmjs.org/leftpad/-/leftpad-1.0.0.tgz' }, /resolved/],
    [{ ...good, resolved: 'https://registry.npmjs.org/evil/-/evil-1.1.0.tgz' }, /resolved/],
    [{ ...good, resolved: 'https://registry.npmjs.org/../leftpad/-/leftpad-1.1.0.tgz' }, /resolved/],
    [{ ...good, resolved: undefined }, /resolved/],
    [{ ...good, integrity: 'sha1-abc=' }, /integrity/],
    [{ ...good, integrity: `${sri('leftpad', '1.1.0')} ${sri('evil', '1.0.0')}` }, /integrity/],
    [{ ...good, hasInstallScript: true }, /install script/],
  ];
  for (const [e, why] of bad) assert.match(String(await npmLock(LOCK, head(e))), why, JSON.stringify(e));
  const scripted = lock({ 'node_modules/leftpad': entry('leftpad', '1.0.0', { hasInstallScript: true }) });
  const kept = lock({ 'node_modules/leftpad': entry('leftpad', '1.1.0', { hasInstallScript: true }) }, BUMP);
  assert.equal(await npmLock(scripted, kept), null, 'an install script the base entry already had');
  const added = lock({ 'node_modules/evil': entry('evil', '1.0.0', { hasInstallScript: true }) });
  assert.match(String(await npmLock(LOCK, added, { 'package.json': pkg() })), /install script/);
});

test('rule 3: the root and workspace entries change only in dependency fields equal to the manifest at head', async () => {
  assert.equal(await npmLock(LOCK, LOCK_BUMP, { 'package.json': BUMP }), null);
  assert.match(String(await npmLock(LOCK, LOCK_BUMP, { 'package.json': pkg() })), /dependencies/);
  const renamed = withPackages(LOCK_BUMP, (p) => {
    (p[''] as Json).version = '2.0.0';
  });
  assert.match(String(await npmLock(LOCK, renamed)), /root entry/);
  const scripts = withPackages(LOCK_BUMP, (p) => {
    (p[''] as Json).hasInstallScript = true;
  });
  assert.match(String(await npmLock(LOCK, scripts)), /root entry/);
  assert.deepEqual(rootEntry(BUMP).dependencies, JSON.parse(BUMP).dependencies);
});

test('rule 3: dependency specs inside a lock entry name no URL, path or tarball, and are strings', async () => {
  const head = (field: string, spec: unknown, version = '1.1.0') =>
    lock({ 'node_modules/leftpad': entry('leftpad', version, { [field]: { dep: spec } }) }, BUMP);
  for (const spec of ['^1.2.0', '>=1 <2 || 3.x', '*', 'latest', '1.0.0-rc.1']) {
    for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      assert.equal(await npmLock(LOCK, head(field, spec)), null, `${field} ${spec}`);
    }
  }
  const rejected: unknown[] = [
    'file:../dep',
    'git+https://x/dep.git',
    'npm:evil@1.0.0',
    'x/dep',
    '../dep',
    'dep.tgz',
    'Dep-1.0.0.TAR.GZ',
    'dep.Tar',
  ];
  for (const spec of [...rejected, { nested: '1.0.0' }, 1, null]) {
    for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      assert.match(String(await npmLock(LOCK, head(field, spec))), new RegExp(`${field}\\.dep`), `${field} ${JSON.stringify(spec)}`);
    }
  }
  const odd = lock({ 'node_modules/leftpad': entry('leftpad', '1.0.0', { dependencies: { dep: 'file:../dep' } }) });
  const kept = lock({ 'node_modules/leftpad': entry('leftpad', '1.1.0', { dependencies: { dep: 'file:../dep' } }) }, BUMP);
  assert.equal(await npmLock(odd, kept), null, 'a value the base entry already had');
});

test('rule 3: a spec inside a lock entry uses only the characters of semver ranges and tags', async () => {
  const check = (spec: string) => {
    const head = withPackages(LOCK, (p) => {
      p['node_modules/extra'] = { ...entry('extra', '1.0.0'), dependencies: { dep: spec } };
    });
    return npmLock(LOCK, head, { 'package.json': pkg() });
  };
  for (const spec of ['.', '..', '.evil', ' .evil', '..\\..\\vendor\\evil', '\\\\host\\share\\evil', 'evil.tgz ', '%2e%2e']) {
    assert.match(String(await check(spec)), /dep is not a registry spec/, JSON.stringify(spec));
  }
  for (const spec of ['^1.2.0', '>=1 <2 || 3.x', '1.0.0 - 2.0.0', '*', '', 'latest', '~1.0.0-rc.1', '1.0.0+build.2']) {
    assert.equal(await check(spec), null, JSON.stringify(spec));
  }
});

test('rule 3: the package name comes from the path segments of the lock key', async () => {
  const added = pkg({ dependencies: { ...PKG.dependencies, '@evilnode_modules/leftpad': '^1.0.0' } });
  const key = 'node_modules/@evilnode_modules/leftpad';
  const files = { 'package.json': added };
  assert.match(String(await npmLock(LOCK, lock({ [key]: entry('leftpad', '1.0.0') }, added), files)), /resolved/);
  assert.equal(await npmLock(LOCK, lock({ [key]: entry('@evilnode_modules/leftpad', '1.0.0') }, added), files), null);
  const named = lock({ 'node_modules/leftpad/node_modules/node_modules': entry('node_modules', '1.0.0') });
  assert.equal(await npmLock(LOCK, named, { 'package.json': pkg() }), null, 'a package named node_modules');
});

test('rule 3: an empty dependency table in the root entry equals an absent one in the manifest', async () => {
  const empty = withPackages(LOCK_BUMP, (p) => {
    (p[''] as Json).optionalDependencies = {};
  });
  assert.equal(await npmLock(LOCK, empty), null);
  const manifest = json({ ...JSON.parse(BUMP), peerDependencies: {} });
  assert.equal(await npmLock(LOCK, LOCK_BUMP, { 'package.json': manifest }), null);
});

// ---- rule 4: Cargo.lock ----

test('rule 4: crates.io packages with a checksum, and a workspace member version bump, are accepted', async () => {
  const head = cargoLock([
    ['shop', '0.2.0'],
    ['serde', '1.0.200', CRATES],
    ['libc', '0.2.100', CRATES],
    ['itoa', '1.0.0', CRATES],
  ]);
  assert.equal(await cargoLockProblem(CARGO_LOCK, head), null);
});

test('rule 4: anything outside [[package]], other sources, extra fields and dropped sources are rejected', async () => {
  const swap = (from: string, to: string) => CARGO_LOCK.replace(from, to);
  const sum = checksum('serde', '1.0.100');
  const bad: Array<[string, RegExp]> = [
    [swap('version = 3', 'version = 4'), /outside \[\[package\]\]/],
    [`${CARGO_LOCK}\n[metadata]\nx = "y"\n`, /outside \[\[package\]\]/],
    [swap(CRATES, 'sparse+https://index.crates.io/'), /serde .*source/],
    [swap(CRATES, 'git+https://github.com/x/serde#abc'), /serde .*source/],
    [swap(`checksum = "${sum}"`, `checksum = "${sum.slice(1)}"`), /serde .*checksum/],
    [swap(`checksum = "${sum}"`, `checksum = "${sum.toUpperCase()}"`), /serde .*checksum/],
    [swap(`checksum = "${sum}"\n`, ''), /serde .*checksum/],
    [swap(`source = "${CRATES}"\nchecksum = "${sum}"\n`, ''), /serde .*no source/],
    [swap('name = "serde"', 'name = "serde"\nreplace = "x"'), /serde .*replace/],
    [`${CARGO_LOCK}\n[[package]]\nname = "evil"\nversion = "0.1.0"\n`, /evil .*no source/],
    [swap('name = "shop"', 'name = "shop"\ndependencies = ["serde"]\nchecksum = "x"'), /shop .*checksum/],
  ];
  for (const [head, why] of bad) assert.match(String(await cargoLockProblem(CARGO_LOCK, head)), why, head);
});
