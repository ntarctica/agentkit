// Boundary suite: an answer that is not an answer is a service failure (exit 2), never a pass. Covers OSV
// batches and pages, advisory documents, npm documents and downloads, and crates.io.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FakeConfig } from './deps-fake.ts';
import { audit, commitAll, DAY, project, writeCargo, writeNpm } from './deps-fake.ts';

async function npmChanged(direct: Record<string, string> = {}) {
  const dir = await project();
  await writeNpm(dir, {}, { foo: '1.0.0' });
  const sha = commitAll(dir);
  await writeNpm(dir, direct, { foo: '1.3.0', ...Object.fromEntries(Object.keys(direct).map((n) => [n, '1.0.0'])) });
  return { dir, env: { AGENTKIT_BASE: sha } };
}

const unavailable = async (cfg: FakeConfig, what: string, direct: Record<string, string> = {}) => {
  const { dir, env } = await npmChanged(direct);
  const r = await audit(dir, cfg, env);
  assert.equal(r.status, 2, `${what}: ${r.stdout}${r.stderr}`);
  assert.match(r.stderr, /deps: audit: /, what);
};

test('strict: an OSV batch with the wrong count, no results or a malformed entry is a failure', async () => {
  for (const osv of ['count', 'missing', 'entry'] as const) await unavailable({ broken: { osv } }, `osv ${osv}`);
});

test('strict: OSV pages are followed to the end, and endless paging fails', async () => {
  const { dir, env } = await npmChanged();
  const paged = await audit(dir, { osvPage2: { 'npm:foo@1.3.0': ['GHSA-page-two'] } }, env);
  assert.equal(paged.status, 1);
  assert.match(paged.stderr, /rule 2: foo@1\.3\.0: known vulnerability GHSA-page-two/);
  await unavailable({ broken: { osv: 'endless' } }, 'endless pages');
});

test('strict: a malformed advisory document is a failure', async () => {
  const fresh = new Date(Date.now() - DAY).toISOString();
  await unavailable(
    {
      npm: { foo: { versions: { '1.0.0': {}, '1.3.0': { time: fresh } } } },
      vulns: { 'npm:foo@1.0.0': ['GHSA-x'] },
      advisories: { 'GHSA-x': [{ ecosystem: 'npm', name: 'foo', fixed: ['1.3.0'] }] },
      broken: { vuln: true },
    },
    'advisory document',
  );
});

test('strict: npm publish times, creation dates and downloads must parse', async () => {
  await unavailable({ npm: { foo: { versions: { '1.0.0': {}, '1.3.0': { time: 'soon' } } } } }, 'unparseable publish time');
  await unavailable({ npm: { foo: { versions: { '1.0.0': {}, '1.3.0': { time: null } } } } }, 'missing publish time');
  await unavailable({ npm: { bar: { created: 'yesterday', versions: { '1.0.0': {} } } } }, 'unparseable creation date', { bar: '^1.0.0' });
  await unavailable({ broken: { downloads: 'many' } }, 'downloads not a number', { bar: '^1.0.0' });
});

test('strict: crates.io dates and download counts must parse', async () => {
  for (const crates of [
    { serde: { created: 'never', versions: { '1.0.0': {} } } },
    { serde: { downloads: Number.NaN, versions: { '1.0.0': {} } } },
    { serde: { versions: { '1.0.0': { time: 'soon' } } } },
  ]) {
    const dir = await project();
    const sha = commitAll(dir);
    await writeCargo(dir, { serde: '1' }, { serde: '1.0.0' });
    const r = await audit(dir, { crates } as FakeConfig, { AGENTKIT_BASE: sha });
    assert.equal(r.status, 2, `${JSON.stringify(crates)}: ${r.stderr}`);
  }
});
