// Boundary suite for the automatic dependency rules in `deps.ts audit` (Cargo).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { audit, commitAll, DAY, project, writeCargo } from './deps-fake.ts';

const fresh = () => new Date(Date.now() - DAY).toISOString();

async function upgrade(base: Record<string, string>, cur: Record<string, string>, direct: Record<string, string> = { serde: '1' }) {
  const dir = await project();
  await writeCargo(dir, direct, base);
  const sha = commitAll(dir);
  await writeCargo(dir, direct, cur);
  return { dir, env: { AGENTKIT_BASE: sha } };
}

test('cargo rule 3: a fresh crate fails; a fix for an in-use advisory and its exactly pinned sibling pass', async () => {
  const { dir, env } = await upgrade({ serde: '1.0.0', serde_derive: '1.0.0' }, { serde: '1.0.1', serde_derive: '1.0.1' });
  const crates = {
    serde: { versions: { '1.0.0': {}, '1.0.1': { time: fresh(), deps: [{ name: 'serde_derive', req: '=1.0.1' }] } } },
    serde_derive: { versions: { '1.0.0': {}, '1.0.1': { time: fresh() } } },
  };
  const young = await audit(dir, { crates }, env);
  assert.equal(young.status, 1);
  assert.match(young.stderr, /rule 3: serde@1\.0\.1 \(crate\): published 1 days ago/);
  assert.match(young.stderr, /try serde@1\.0\.0/);

  const fixed = await audit(
    dir,
    {
      crates,
      vulns: { 'crates.io:serde@1.0.0': ['RUSTSEC-2099-0001'] },
      advisories: { 'RUSTSEC-2099-0001': [{ ecosystem: 'crates.io', name: 'serde', fixed: ['1.0.1'] }] },
    },
    env,
  );
  assert.equal(fixed.status, 0, fixed.stderr);
});

test('cargo rule 2: a changed yanked crate fails; an unchanged yanked crate warns', async () => {
  const { dir, env } = await upgrade({ serde: '1.0.0', libc: '0.2.150' }, { serde: '1.0.1', libc: '0.2.150' });
  const r = await audit(
    dir,
    {
      crates: {
        serde: { versions: { '1.0.0': {}, '1.0.1': { yanked: true } } },
        libc: { versions: { '0.2.150': { yanked: true } } },
      },
    },
    env,
  );
  assert.equal(r.status, 1);
  assert.match(r.stderr, /rule 2: serde@1\.0\.1 \(crate\): yanked from crates\.io/);
  assert.match(r.stderr, /warning: libc@0\.2\.150 \(crate\): yanked from crates\.io/);
  assert.doesNotMatch(r.stderr, /rule 2: libc/);
});

test('cargo rule 5: a new direct crate needs 90 days and 10,000 recent downloads', async () => {
  const { dir, env } = await upgrade({ serde: '1.0.0' }, { serde: '1.0.0', serdee: '1.0.0' }, { serde: '1', serdee: '1' });
  const r = await audit(
    dir,
    {
      crates: {
        serde: { versions: { '1.0.0': {} } },
        serdee: { created: new Date(Date.now() - 5 * DAY).toISOString(), downloads: 40, versions: { '1.0.0': {} } },
      },
    },
    env,
  );
  assert.equal(r.status, 1);
  assert.match(r.stderr, /rule 5: serdee \(crate\): new dependency first published 5 days ago with 40 recent downloads/);
  assert.doesNotMatch(r.stderr, /rule 5: serde /);
});
