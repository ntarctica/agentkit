import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TourData } from '../../src/tour/collect.ts';
import { frontmatter } from '../../src/tour/collect.ts';
import { codeUrl, esc, render } from '../../src/tour/render.ts';

const lay = { width: 100, height: 50, parts: [{ id: 'a', x: 0, y: 0, w: 100, h: 48 }], groups: [], links: [] };
const data = {
  name: 'x</script>',
  summary: 's',
  groups: [],
  groupChanges: {},
  parts: [{ id: 'a', name: 'A', kind: 'app', summary: 'a', paths: [], evidence: [], entry: [], testFiles: [], risk: 'high' }],
  links: [],
  flows: [],
  decisions: [],
  stories: [],
  hardProblems: [],
  narratives: [],
  prs: null,
  prsNote: 'no GitHub repository for this project',
  debates: [],
  history: [],
  harness: { verbs: [], workflow: [], protected: [], implementers: [], risk: { high: [], maxLowLines: 1, maxLowFiles: 1 } },
  repo: null,
  head: null,
  layout: { system: lay, parts: lay },
} as unknown as TourData;

test('escapes markup and keeps the data script from closing early', () => {
  assert.equal(esc('<a href="x">&</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;');
  const html = render(data);
  assert.equal(html.match(/<\/script>/g)?.length, 2);
  assert.match(html, /x\\u003c\/script>/);
});

test('code links need a GitHub repo and a commit; otherwise the path stays plain', () => {
  assert.equal(codeUrl({ repo: { owner: 'o', name: 'r' }, head: 'abc' }, 'a/b.ts', [1, 3]), 'https://github.com/o/r/blob/abc/a/b.ts#L1-L3');
  assert.equal(codeUrl({ repo: null, head: 'abc' }, 'a.ts'), null);
});

test('high-risk parts say they need a human approval; missing PRs are explained', () => {
  const html = render(data);
  assert.match(html, /PRs touching this need a human approval/);
  assert.match(html, /Pull requests were not available \(no GitHub repository/);
  assert.doesNotMatch(html, /id="stories"/);
});

test('frontmatter reads simple key: value lines', () => {
  assert.deepEqual(frontmatter('---\nname: a\ndescription: b: c\n---\nbody'), { name: 'a', description: 'b: c' });
});

test('render emits href only for http(s) urls, even for data that skipped validation', () => {
  const bad = ['javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd'];
  for (const url of bad) {
    const d = {
      ...data,
      prs: [{ number: 7, url, parts: [] }],
      decisions: [
        {
          id: 'd',
          title: 'T',
          chose: 'c',
          refs: [],
          tradeoffs: [],
          alternatives: [],
          evidence: [],
          sources: [{ title: 'Src', url, claim: 'c', accessed: '2026-01-01' }],
        },
      ],
      stories: [
        {
          id: 's',
          title: 'S',
          hook: 'h',
          arc: { context: 'c', tension: 't', options: 'o', decision: 'd', debate: 'd', outcome: 'o', open: 'o' },
          beats: [{ text: 'b', highlight: [], refs: [{ pr: 7 }, { source: { title: 'Src2', url, claim: 'c', accessed: '2026-01-01' } }] }],
        },
      ],
    } as unknown as TourData;
    const html = render(d);
    assert.doesNotMatch(html, /href="(javascript|data|file):/i, url);
    assert.match(html, /Src2/);
  }
  const ok = render({
    ...data,
    decisions: [
      {
        id: 'd',
        title: 'T',
        chose: 'c',
        refs: [],
        tradeoffs: [],
        alternatives: [],
        evidence: [],
        sources: [{ title: 'Good', url: 'https://example.com/a', claim: 'c', accessed: '2026-01-01' }],
      },
    ],
  } as unknown as TourData);
  assert.match(ok, /href="https:\/\/example\.com\/a"/);
});
