import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { debatesFrom, fetchPrs, linkHardProblems, parseHardProblems, partsFor } from '../../src/tour/records.ts';
import { tmpProject } from '../core/helpers.ts';

type Any = any;

const MAP = {
  parts: [{ id: 'api', paths: ['src/api/**'] }, { id: 'db', paths: ['db/**'] }, { id: 'psp' }],
};

const MD = `# Hard problems

Intro text.

## Bundles on one model

Narrative body.
More.

## 1. Payments without locks

Status: Solved (#7, #9, #7)

- Problem: held locks.
- Approach: capture after commit.
- Solution: kill test.
- Tradeoff: sync refunds.
- Extra: other.

## 2. Reporting

Status: open
- Problem: scans.
`;

test('parseHardProblems: numbered entries, narratives, status and PRs', () => {
  const { problems, narratives } = parseHardProblems(MD);
  assert.deepEqual(narratives, [{ title: 'Bundles on one model', body: 'Narrative body.\nMore.' }]);
  assert.equal(problems.length, 2);
  const [p1, p2] = problems;
  assert.deepEqual([p1.number, p1.title, p1.status, p1.prs, p1.parts], [1, 'Payments without locks', 'solved', [7, 9], []]);
  assert.equal(p1.problem, 'held locks.');
  assert.equal(p1.approach, 'capture after commit.');
  assert.equal(p1.solution, 'kill test.');
  assert.equal(p1.tradeoff, 'sync refunds.');
  assert.match(p1.body, /Extra: other/);
  assert.deepEqual([p2.number, p2.status, p2.prs, p2.approach], [2, 'open', [], undefined]);
});

test('partsFor: sorted ids whose paths match', () => {
  assert.deepEqual(partsFor(['db/x.sql', 'src/api/a.ts', 'README.md'], MAP), ['api', 'db']);
  assert.deepEqual(partsFor([], MAP), []);
});

const REVIEW = {
  version: 1,
  base: 'a',
  head: 'b',
  findings: [
    {
      id: 'f1',
      severity: 'blocking',
      file: 'src/api/main.ts',
      claim: 'c1',
      evidence: 'e',
      resolution: { kind: 'fixed', commit: 'c1' },
      recheck: 'resolved',
    },
    { id: 'f2', severity: 'minor', file: 'db/s.sql', claim: 'c2', evidence: 'e', resolution: { kind: 'dismissed', reason: 'small' } },
    { id: 'f3', severity: 'major', file: 'x.ts', claim: 'c3', evidence: 'e' },
    { id: 'f4', severity: 'major', file: 'x.ts', claim: 'c4', evidence: 'e', resolution: { kind: 'fixed', commit: 'c9' } },
  ],
};

async function fake(handler?: (path: string) => number | undefined) {
  const requests: string[] = [];
  const pulls = [
    {
      number: 9,
      title: 'later',
      body: '## Summary\n\nLater one.\n\n## Tradeoffs\n- a\n- b\n\nmore text\n',
      merged_at: '2026-11-21T00:00:00Z',
      html_url: 'u9',
    },
    {
      number: 7,
      title: 'first',
      body: `## Summary\n\nCapture after commit.\n\nTradeoffs:\n- Refunds sync.\n\n## Review\n<!-- agentkit-review ${JSON.stringify(REVIEW)} -->`,
      merged_at: '2026-11-20T00:00:00Z',
      html_url: 'u7',
    },
    { number: 8, title: 'unmerged', body: '', merged_at: null, html_url: '' },
  ];
  const server = createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0];
    requests.push(req.url ?? '');
    const code = handler?.(path);
    if (code) {
      res.writeHead(code);
      return res.end('{}');
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    if (path === '/repos/acme/shop/pulls') return res.end(JSON.stringify(pulls));
    if (path === '/repos/acme/shop/pulls/7/files')
      return res.end(JSON.stringify([{ filename: 'src/api/main.ts' }, { filename: 'db/s.sql' }]));
    if (path === '/repos/acme/shop/pulls/9/files') return res.end(JSON.stringify([{ filename: 'README.md' }]));
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    api: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

async function withEnv<T>(env: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const old: Record<string, string | undefined> = {};
  for (const k of Object.keys(env)) {
    old[k] = process.env[k];
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(old)) {
      if (old[k] === undefined) delete process.env[k];
      else process.env[k] = old[k];
    }
  }
}

test('fetchPrs: merged PRs sorted ascending with files, parts, summary, tradeoffs and review', async () => {
  const gh = await fake();
  try {
    const dir = await tmpProject('shop');
    const prs = await withEnv({ AGENTKIT_GITHUB_API: gh.api, AGENTKIT_GITHUB_REPO: 'acme/shop', GH_TOKEN: 't' }, () => fetchPrs(dir, MAP));
    assert.ok(prs);
    assert.deepEqual(
      prs.map((p) => p.number),
      [7, 9],
    );
    const [a, b] = prs as Any[];
    assert.equal(a.summary, 'Capture after commit.');
    assert.deepEqual(a.tradeoffs, ['Refunds sync.']);
    assert.deepEqual(a.files, ['src/api/main.ts', 'db/s.sql']);
    assert.deepEqual(a.parts, ['api', 'db']);
    assert.equal(a.url, 'u7');
    assert.equal(a.mergedAt, '2026-11-20T00:00:00Z');
    assert.equal(a.review.findings.length, 4);
    assert.deepEqual(b.tradeoffs, ['a', 'b']);
    assert.equal(b.review, null);
    assert.ok(gh.requests.some((r) => r.includes('state=closed') && r.includes('sort=updated') && r.includes('direction=desc')));

    const debates = debatesFrom(prs, MAP);
    assert.deepEqual(
      debates.map((d) => [d.pr, d.id, d.severity, d.outcome, d.parts.join(',')]),
      [
        [7, 'f1', 'blocking', 'fixed in c1, recheck resolved', 'api'],
        [7, 'f2', 'minor', 'dismissed: small', 'db'],
        [7, 'f3', 'major', 'open', ''],
        [7, 'f4', 'major', 'fixed in c9', ''],
      ],
    );
    assert.equal(debates[0].claim, 'c1');
    assert.equal(debates[0].file, 'src/api/main.ts');

    const problems = parseHardProblems(MD).problems;
    const linked = linkHardProblems(problems, prs);
    assert.deepEqual(linked[0].parts, ['api', 'db']);
    assert.deepEqual(linked[1].parts, []);
    assert.deepEqual(linkHardProblems(problems, null)[0].parts, []);
  } finally {
    await gh.close();
  }
});

test('fetchPrs: null on HTTP error, unreachable host, no token, no repo', async () => {
  const dir = await tmpProject('shop');
  const gh = await fake((p) => (p.endsWith('/files') ? 500 : undefined));
  try {
    const env = { AGENTKIT_GITHUB_API: gh.api, AGENTKIT_GITHUB_REPO: 'acme/shop', GH_TOKEN: 't' };
    assert.equal(await withEnv(env, () => fetchPrs(dir, MAP)), null);
    assert.equal(await withEnv({ ...env, AGENTKIT_GITHUB_API: 'http://127.0.0.1:9' }, () => fetchPrs(dir, MAP)), null);
    assert.equal(await withEnv({ ...env, AGENTKIT_GITHUB_REPO: '' }, () => fetchPrs(dir, MAP)), null);
  } finally {
    await gh.close();
  }
});

test('fetchPrs: no token means null without a request', async () => {
  const gh = await fake();
  try {
    const dir = await tmpProject('shop');
    execFileSync('git', ['-C', dir, 'init', '-q']);
    // PATH without gh so `gh auth token` cannot supply one.
    const r = await withEnv(
      {
        AGENTKIT_GITHUB_API: gh.api,
        AGENTKIT_GITHUB_REPO: 'acme/shop',
        GH_TOKEN: undefined,
        GITHUB_TOKEN: undefined,
        PATH: '/nonexistent',
      },
      () => fetchPrs(dir, MAP),
    );
    assert.equal(r, null);
    assert.equal(gh.requests.length, 0);
  } finally {
    await gh.close();
  }
});
