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
