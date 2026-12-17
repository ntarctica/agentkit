// Boundary suite for the automatic dependency rules in `deps.ts audit` (npm): advisories on changed and
// unchanged packages, release age and its fix exemption, trust signals, new direct dependencies, suggestions.
// The base is a commit named by AGENTKIT_BASE.
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { FakeConfig, NpmVersion } from './deps-fake.ts';
import { audit, commitAll, DAY, DEAD_ENV, deps, json, OLD, project, put, writeNpm } from './deps-fake.ts';

const fresh = () => new Date(Date.now() - DAY).toISOString();

// A project whose base commit locks `base` and whose working tree locks `cur`. Returns dir and the base env.
async function upgrade(
  base: Record<string, string | Record<string, unknown>>,
  cur: Record<string, string | Record<string, unknown>>,
  direct: { base?: Record<string, string>; cur?: Record<string, string> } = {},
) {
  const dir = await project();
  await writeNpm(dir, direct.base ?? {}, base);
  const sha = commitAll(dir);
  await writeNpm(dir, direct.cur ?? direct.base ?? {}, cur);
  return { dir, env: { AGENTKIT_BASE: sha } };
}

const versions = (v: Record<string, NpmVersion>) => ({ versions: v });

test('rule 3: a fresh release with no advisory fails and names an older version to try', async () => {
  const { dir, env } = await upgrade({ foo: '1.0.0' }, { foo: '1.1.0' });
  const r = await audit(dir, { npm: { foo: versions({ '1.0.0': {}, '1.0.5': {}, '1.1.0': { time: fresh() } }) } }, env);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /rule 3: foo@1\.1\.0: published 1 days ago; minReleaseAgeDays is 7/);
  assert.match(r.stderr, /try foo@1\.0\.5/);
});

test('rule 3: the same release passes when an advisory for the in-use version names it as fixed', async () => {
  const { dir, env } = await upgrade({ foo: '1.0.0' }, { foo: '1.1.0' });
  const r = await audit(
    dir,
    {
      npm: { foo: versions({ '1.0.0': {}, '1.1.0': { time: fresh() } }) },
      vulns: { 'npm:foo@1.0.0': ['GHSA-fix'] },
      advisories: { 'GHSA-fix': [{ ecosystem: 'npm', name: 'foo', fixed: ['1.1.0'] }] },
    },
    env,
  );
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /audit ok/);
});

test('rule 3: an advisory for another package, ecosystem or fixed version does not exempt', async () => {
  const { dir, env } = await upgrade({ foo: '1.0.0' }, { foo: '1.1.0' });
  for (const affected of [
    [{ ecosystem: 'npm', name: 'bar', fixed: ['1.1.0'] }],
    [{ ecosystem: 'crates.io', name: 'foo', fixed: ['1.1.0'] }],
    [{ ecosystem: 'npm', name: 'foo', fixed: ['1.0.9'] }],
  ]) {
    const r = await audit(
      dir,
      {
        npm: { foo: versions({ '1.0.0': {}, '1.1.0': { time: fresh() } }) },
        vulns: { 'npm:foo@1.0.0': ['GHSA-other'] },
        advisories: { 'GHSA-other': affected },
      },
      env,
    );
    assert.equal(r.status, 1, JSON.stringify(affected));
    assert.match(r.stderr, /rule 3: foo@1\.1\.0/, JSON.stringify(affected));
  }
});

test('rule 3: a sibling in use that the fix release pins exactly is exempt; a range or a new name is not', async () => {
  // The registry's foo@1.1.0 lists the same dependencies as its lock entry, as a real release would.
  const cfg = (deps: Record<string, string>): FakeConfig => ({
    npm: {
      foo: versions({ '1.0.0': {}, '1.1.0': { time: fresh(), deps } }),
      'foo-core': versions({ '1.0.0': {}, '1.1.0': { time: fresh() } }),
      'foo-new': versions({ '1.1.0': { time: fresh() } }),
    },
    vulns: { 'npm:foo@1.0.0': ['GHSA-fix'] },
    advisories: { 'GHSA-fix': [{ ecosystem: 'npm', name: 'foo', fixed: ['1.1.0'] }] },
  });
  const pinned = await upgrade(
    { foo: '1.0.0', 'foo-core': '1.0.0' },
    { foo: { version: '1.1.0', dependencies: { 'foo-core': '1.1.0' } }, 'foo-core': '1.1.0' },
  );
  const ok = await audit(pinned.dir, cfg({ 'foo-core': '1.1.0' }), pinned.env);
  assert.equal(ok.status, 0, ok.stderr);

  const ranged = await upgrade(
    { foo: '1.0.0', 'foo-core': '1.0.0' },
    { foo: { version: '1.1.0', dependencies: { 'foo-core': '^1.1.0' } }, 'foo-core': '1.1.0' },
  );
  const range = await audit(ranged.dir, cfg({ 'foo-core': '^1.1.0' }), ranged.env);
  assert.equal(range.status, 1);
  assert.match(range.stderr, /rule 3: foo-core@1\.1\.0/);

  const added = await upgrade({ foo: '1.0.0' }, { foo: { version: '1.1.0', dependencies: { 'foo-new': '1.1.0' } }, 'foo-new': '1.1.0' });
  const fresh2 = await audit(added.dir, cfg({ 'foo-new': '1.1.0' }), added.env);
  assert.equal(fresh2.status, 1);
  assert.match(fresh2.stderr, /rule 3: foo-new@1\.1\.0/);
});

test('rule 2: a MAL- advisory fails on an unchanged package, and no exception covers it', async () => {
  const { dir, env } = await upgrade({ bar: '1.0.0' }, { bar: '1.0.0' });
  const expires = new Date(Date.now() + 30 * DAY).toISOString().slice(0, 10);
  await put(
    dir,
    '.agentkit/deps.json',
    json({
      minReleaseAgeDays: 7,
      exceptions: [{ kind: 'vuln', package: 'bar', version: '1.0.0', id: 'MAL-2026-1', reason: 'r', expires }],
    }),
  );
  const r = await audit(dir, { vulns: { 'npm:bar@1.0.0': ['MAL-2026-1'] } }, env);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /rule 2: bar@1\.0\.0: malicious package MAL-2026-1/);
});

test('rule 2: an advisory on an unchanged package warns and does not fail', async () => {
  const { dir, env } = await upgrade({ bar: '1.0.0', foo: '1.0.0' }, { bar: '1.0.0', foo: '1.3.0' });
  const r = await audit(dir, { vulns: { 'npm:bar@1.0.0': ['GHSA-old'] } }, env);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /warning: bar@1\.0\.0: known vulnerability GHSA-old/);
});

test('rule 2: a changed package fails on an advisory that no in-use version has', async () => {
  const { dir, env } = await upgrade({ foo: '1.0.0' }, { foo: '1.3.0' });
  const r = await audit(dir, { vulns: { 'npm:foo@1.3.0': ['GHSA-new'] } }, env);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /rule 2: foo@1\.3\.0: known vulnerability GHSA-new/);
  assert.match(r.stderr, /try foo@1\.0\.0/);
});

test('rule 2: an upgrade that clears one advisory and keeps another passes', async () => {
  const { dir, env } = await upgrade({ foo: '1.0.0' }, { foo: '1.1.0' });
  const r = await audit(
    dir,
    {
      npm: { foo: versions({ '1.0.0': {}, '1.1.0': { time: fresh() } }) },
      vulns: { 'npm:foo@1.0.0': ['GHSA-a', 'GHSA-b'], 'npm:foo@1.1.0': ['GHSA-b'] },
      advisories: { 'GHSA-a': [{ ecosystem: 'npm', name: 'foo', fixed: ['1.1.0'] }] },
    },
    env,
  );
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /warning: foo@1\.1\.0: known vulnerability GHSA-b/);
});

test('rule 4: provenance lost within a major line fails; across majors it does not', async () => {
  const npm = { foo: versions({ '1.0.0': { attested: true }, '1.3.0': {}, '2.0.0': {} }) };
  const within = await upgrade({ foo: '1.0.0' }, { foo: '1.3.0' });
  const lost = await audit(within.dir, { npm }, within.env);
  assert.equal(lost.status, 1);
  assert.match(lost.stderr, /rule 4: foo@1\.3\.0: no provenance; foo@1\.0\.0 had it/);
  assert.match(lost.stderr, /try foo@1\.0\.0/, 'the in-use version passes');

  const across = await upgrade({ foo: '1.0.0' }, { foo: '2.0.0' });
  const major = await audit(across.dir, { npm }, across.env);
  assert.equal(major.status, 0, major.stderr);
});

test('rule 4: an install script that no in-use version had fails', async () => {
  const added = await upgrade({ foo: '1.0.0' }, { foo: { version: '1.3.0', hasInstallScript: true } });
  const r = await audit(added.dir, { npm: { foo: versions({ '1.0.0': {}, '1.3.0': { installScript: true } }) } }, added.env);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /rule 4: foo@1\.3\.0: adds an install script/);

  const had = await upgrade({ foo: { version: '1.0.0', hasInstallScript: true } }, { foo: { version: '1.3.0', hasInstallScript: true } });
  const both = { npm: { foo: versions({ '1.0.0': { installScript: true }, '1.3.0': { installScript: true } }) } };
  const ok = await audit(had.dir, both, had.env);
  assert.equal(ok.status, 0, ok.stderr);
});

test('rule 4 exceptions (trust) and rule 5 exceptions (new) are honored', async () => {
  const { dir, env } = await upgrade({ foo: '1.0.0' }, { foo: '1.3.0', lodahs: '1.0.0' }, { cur: { lodahs: '^1.0.0' } });
  const expires = new Date(Date.now() + 30 * DAY).toISOString().slice(0, 10);
  await put(
    dir,
    '.agentkit/deps.json',
    json({
      minReleaseAgeDays: 7,
      exceptions: [
        { kind: 'trust', package: 'foo', version: '1.3.0', reason: 'maintainer moved CI', expires },
        { kind: 'new', package: 'lodahs', version: '1.0.0', reason: 'internal fork', expires },
      ],
    }),
  );
  const cfg = {
    npm: { foo: versions({ '1.0.0': { attested: true }, '1.3.0': {} }) },
    downloads: { lodahs: 12 },
  };
  const r = await audit(dir, cfg, env);
  assert.equal(r.status, 0, r.stderr);
});

test('rule 5: a new direct dependency must be 90 days old with 10,000 weekly downloads', async () => {
  const { dir, env } = await upgrade({}, { lodahs: '1.0.0', zod: '1.0.0', inner: '1.0.0' }, { cur: { lodahs: '^1.0.0', zod: '^1.0.0' } });
  const r = await audit(
    dir,
    {
      npm: { lodahs: { created: new Date(Date.now() - 10 * DAY).toISOString(), versions: { '1.0.0': {} } } },
      downloads: { lodahs: 50, inner: 3 },
    },
    env,
  );
  assert.equal(r.status, 1);
  assert.match(r.stderr, /rule 5: lodahs: new dependency first published 10 days ago with 50 downloads last week/);
  assert.match(r.stderr, /write the code in the project or choose an established package/);
  assert.doesNotMatch(r.stderr, /rule 5: zod/);
  assert.doesNotMatch(r.stderr, /rule 5: inner/, 'only direct dependencies');
});

test('suggestions look at no more than 10 older stable versions', async () => {
  const v: Record<string, NpmVersion> = { '1.0.0': {} };
  for (let i = 1; i <= 12; i++) v[`1.${i}.0`] = { time: fresh() };
  v['1.12.1-rc.1'] = {};
  v['1.13.0'] = { time: fresh() };
  const { dir, env } = await upgrade({ foo: '0.9.0' }, { foo: '1.13.0' });
  const r = await audit(dir, { npm: { foo: versions({ '0.9.0': {}, ...v }) } }, env);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /rule 3: foo@1\.13\.0/);
  assert.match(r.stderr, /no passing version found/);
});

test('no base lockfile: everything is changed and nothing is in use', async () => {
  const dir = await project();
  const sha = commitAll(dir);
  await writeNpm(dir, {}, { bar: '1.0.0' });
  const r = await audit(dir, { vulns: { 'npm:bar@1.0.0': ['GHSA-old'] } }, { AGENTKIT_BASE: sha });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /rule 2: bar@1\.0\.0: known vulnerability GHSA-old/);
});

test('an unreadable AGENTKIT_BASE fails', async () => {
  const dir = await project();
  await writeNpm(dir, {}, { bar: '1.0.0' });
  const r = await audit(dir, {}, { AGENTKIT_BASE: 'no-such-commit' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /AGENTKIT_BASE no-such-commit/);
});

test('audit --changed skips without dependency changes and audits with them', async () => {
  const dir = await project();
  await writeNpm(dir, {}, { bar: '1.0.0' });
  const sha = commitAll(dir);
  await put(dir, 'README.md', '# p\n');
  const none = await deps(dir, ['audit', '--changed'], { env: { ...DEAD_ENV, AGENTKIT_BASE: sha } });
  assert.equal(none.status, 0, none.stderr);
  assert.match(none.stdout, /deps: no dependency changes/);

  for (const rel of ['package-lock.json', '.npmrc', '.agentkit/deps.json', 'packages/w/package.json', '.cargo/config.toml']) {
    const before = commitAll(dir);
    await put(dir, rel, rel.endsWith('.json') ? json({ minReleaseAgeDays: 7, exceptions: [], name: 'w' }) : 'x=1\n');
    if (rel === 'package-lock.json') await writeNpm(dir, {}, { bar: '1.0.1' });
    const r = await deps(dir, ['audit', '--changed'], { env: { ...DEAD_ENV, AGENTKIT_BASE: before } });
    assert.equal(r.status, 2, `${rel}: ${r.stdout}${r.stderr}`);
    if (rel !== 'package-lock.json') await rm(join(dir, rel));
  }
});

test('bundled entries: the parent version document must list the bundle', async () => {
  const entries = {
    parent: { version: '1.0.0', bundleDependencies: ['inner'] },
    'node_modules/parent/node_modules/inner': { version: '1.0.0', inBundle: true, resolved: undefined, integrity: undefined },
  };
  const { dir, env } = await upgrade({}, entries);
  const honest = await audit(dir, { npm: { parent: versions({ '1.0.0': { bundles: ['inner'] } }) }, absent: ['inner'] }, env);
  assert.equal(honest.status, 0, honest.stderr);
  // bundleDependencies: true in the registry means every dependency, so the lock entry lists the same edge.
  await writeNpm(dir, {}, { ...entries, parent: { ...entries.parent, dependencies: { inner: '^1.0.0' } } });
  const all = await audit(
    dir,
    { npm: { parent: versions({ '1.0.0': { bundles: true, deps: { inner: '^1.0.0' } } }) }, absent: ['inner'] },
    env,
  );
  assert.equal(all.status, 0, all.stderr);

  await writeNpm(dir, {}, entries);
  const forged = await audit(dir, { npm: { parent: versions({ '1.0.0': {} }) }, absent: ['inner'] }, env);
  assert.equal(forged.status, 1);
  assert.match(forged.stderr, /inner@1\.0\.0: parent@1\.0\.0 does not bundle inner in the registry; treated as not bundled/);
});

test('rule 3: a bundled copy of a fix release exempts nothing through pins in its lock entry', async () => {
  const parent = { version: '1.0.0', bundleDependencies: ['foo'] };
  const { dir, env } = await upgrade({ foo: '1.0.0', evil: '1.0.0', parent }, { foo: '1.0.0' });
  const inner = { version: '1.1.0', inBundle: true, resolved: undefined, integrity: undefined, dependencies: { evil: '6.6.6' } };
  await writeNpm(
    dir,
    {},
    {
      foo: '1.0.0',
      evil: '6.6.6',
      parent,
      'node_modules/parent/node_modules/foo': inner,
    },
  );
  const world = {
    npm: {
      foo: versions({ '1.0.0': {}, '1.1.0': {} }),
      evil: versions({ '1.0.0': {}, '6.6.6': { time: fresh() } }),
      parent: versions({ '1.0.0': { bundles: ['foo'] } }),
    },
    vulns: { 'npm:foo@1.0.0': ['GHSA-fix'] },
    advisories: { 'GHSA-fix': [{ ecosystem: 'npm', name: 'foo', fixed: ['1.1.0'] }] },
  };
  const r = await audit(dir, world, env);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /rule 3: evil@6\.6\.6/);
});

test('missing deps.json means defaults; old allowlist keys are accepted and ignored', async () => {
  const { dir, env } = await upgrade({ foo: '1.0.0' }, { foo: '1.3.0' });
  await rm(join(dir, '.agentkit/deps.json'));
  assert.equal((await deps(dir, 'check')).status, 0);
  assert.equal((await audit(dir, {}, env)).status, 0);
  await put(dir, '.agentkit/deps.json', json({ npm: { allow: [] }, cargo: { allow: [] }, minReleaseAgeDays: 7, exceptions: [] }));
  const r = await audit(dir, {}, env);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(OLD);
});
