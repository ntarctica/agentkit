import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validate } from '../../src/arch/index.ts';

type Any = any; // biome-ignore lint/suspicious/noExplicitAny: test fixture mutation

const base = (): Any => ({
  version: 1,
  name: 'x',
  summary: 's',
  parts: [{ id: 'a', name: 'A', summary: 'a', kind: 'app' }],
  links: [],
  flows: [],
});

const errs = (m: Any): string[] => validate(m).errors;

test('source urls must be http or https', () => {
  for (const url of ['javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'not a url']) {
    const m = base();
    m.decisions = [
      {
        id: 'd',
        title: 't',
        chose: 'c',
        refs: ['a'],
        tradeoffs: [],
        alternatives: [],
        evidence: [{ path: 'a.ts' }],
        sources: [{ title: 't', url, claim: 'c', accessed: '2026-01-01' }],
      },
    ];
    assert.ok(
      errs(m).some((e) => e.includes('decisions[0].sources[0].url')),
      url,
    );
  }
  const ok = base();
  ok.decisions = [
    {
      id: 'd',
      title: 't',
      chose: 'c',
      refs: ['a'],
      tradeoffs: [],
      alternatives: [],
      evidence: [{ path: 'a.ts' }],
      sources: [{ title: 't', url: 'https://example.com/x', claim: 'c', accessed: '2026-01-01' }],
    },
  ];
  assert.deepEqual(errs(ok), []);
});

test('evidence and entry paths must be relative and stay inside the repo', () => {
  for (const path of ['../x', 'a/../../x', '/etc/passwd', 'a\\b']) {
    const m = base();
    m.parts[0].evidence = [{ path }];
    m.parts[0].entry = [{ path }];
    const e = errs(m);
    assert.ok(
      e.some((x) => x.includes('parts[0].evidence[0].path')),
      path,
    );
    assert.ok(
      e.some((x) => x.includes('parts[0].entry[0].path')),
      path,
    );
  }
  const ok = base();
  ok.parts[0].evidence = [{ path: 'src/a.ts' }];
  assert.deepEqual(errs(ok), []);
});

test('sources.hardProblems must be a safe relative path', () => {
  for (const p of ['../outside.md', '/etc/passwd', 'a\\b.md']) {
    const m = base();
    m.sources = { hardProblems: p };
    assert.ok(
      errs(m).some((e) => e.includes('sources.hardProblems')),
      p,
    );
  }
  const ok = base();
  ok.sources = { hardProblems: 'docs/hard-problems.md' };
  assert.deepEqual(errs(ok), []);
});
