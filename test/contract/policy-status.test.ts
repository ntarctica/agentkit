// pr-policy publishes its verdict as one commit status named `pr-policy` on the PR head. GitHub keeps one status
// per context per commit and replaces it, so a later run (after an approval) overwrites an earlier failure instead
// of leaving a failed check run beside the new one. The job itself succeeds whenever it could publish the verdict.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as core from '../../src/core/index.ts';
import { PKG_ROOT } from '../../src/paths.ts';
import { read, tmpProject } from '../core/helpers.ts';

type Json = Record<string, unknown>;
const OWNER_REPO = 'acme/shop';
const HEAD = 'a'.repeat(40);
const BOT = 'acme-agent[bot]';

const GOOD = `## Summary

x

## Risk

Low.

## Brief and design

Goal: a thing.
Alternatives: another thing (worse).

## Tests and gates

check: ok

## Visuals

n/a

## Review

No findings.
<!-- agentkit-review {"version":1,"base":"a","head":"b","findings":[]} -->
`;

interface Req {
  method: string;
  path: string;
  body: Json | null;
}

async function fakeGitHub(pr: Json, files: Json[], opts: { statusCode?: number } = {}) {
  const requests: Req[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const r: Req = { method: req.method ?? 'GET', path: (req.url ?? '').split('?')[0], body: raw ? (JSON.parse(raw) as Json) : null };
      requests.push(r);
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (r.path === `/repos/${OWNER_REPO}/pulls/5`) return send(200, pr);
      if (r.path === `/repos/${OWNER_REPO}/pulls/5/files`) return send(200, files);
      if (r.path === `/repos/${OWNER_REPO}/pulls/5/reviews`) return send(200, []);
      if (r.method === 'POST' && r.path === `/repos/${OWNER_REPO}/statuses/${HEAD}`) return send(opts.statusCode ?? 201, {});
      // Contributor history: no merged PRs, so the repository is not established and the contributor rule is off.
      if (r.method === 'GET' && r.path === '/search/issues') return send(200, { total_count: 0, incomplete_results: false, items: [] });
      if (r.path === '/graphql') return send(200, { data: {} });
      send(404, { message: `not found: ${r.method} ${r.path}` });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    api: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    statuses: () => requests.filter((q) => q.method === 'POST' && q.path.includes('/statuses/')).map((q) => q.body as Json),
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

async function runPolicy(pr: Json, files: Json[], opts: { statusCode?: number; summary?: string } = {}) {
  const gh = await fakeGitHub({ number: 5, node_id: 'PR_5', labels: [], user: { login: BOT }, head: { sha: HEAD }, ...pr }, files, opts);
  try {
    const dir = await tmpProject('shop');
    execFileSync('git', ['-C', dir, 'init', '-q']);
    const event = join(dir, 'event.json');
    await writeFile(event, JSON.stringify({ pull_request: { number: 5 }, repository: { full_name: OWNER_REPO } }));
    const r = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [join(PKG_ROOT, 'src/cli.ts'), 'pr-policy'], {
        cwd: dir,
        timeout: 30_000,
        env: {
          ...process.env,
          AGENTKIT_GITHUB_API: gh.api,
          GITHUB_TOKEN: 'ci-token',
          GITHUB_EVENT_PATH: event,
          GITHUB_SERVER_URL: 'https://github.com',
          GITHUB_REPOSITORY: OWNER_REPO,
          GITHUB_RUN_ID: '777',
          GITHUB_STEP_SUMMARY: opts.summary ?? join(dir, 'summary.md'),
        },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.on('error', reject);
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    });
    return { r, statuses: gh.statuses() };
  } finally {
    await gh.close();
  }
}

const RUN_URL = `https://github.com/${OWNER_REPO}/actions/runs/777`;

test('a failing PR gets a pending then a failure status on its head commit, and the job succeeds', async () => {
  const { r, statuses } = await runPolicy({ title: 'Changed stuff', body: '## Summary\n\nx\n' }, [
    { filename: 'src/a.ts', additions: 1, deletions: 0 },
  ]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(
    statuses.map((s) => [s.context, s.state]),
    [
      ['pr-policy', 'pending'],
      ['pr-policy', 'failure'],
    ],
  );
  const last = statuses[1];
  assert.equal(last.target_url, RUN_URL);
  assert.ok(String(last.description).length <= 140, 'GitHub limits descriptions to 140 characters');
  assert.match(String(last.description), /title|section|review/i);
});

test('a passing PR gets a success status', async () => {
  const { r, statuses } = await runPolicy({ title: 'feat(app): change things', body: GOOD }, [
    { filename: 'src/a.ts', additions: 1, deletions: 0 },
  ]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(statuses.at(-1)?.state, 'success');
  assert.equal(statuses.at(-1)?.context, 'pr-policy');
});

test('if the status cannot be published the job fails', async () => {
  const { r } = await runPolicy({ title: 'feat(app): change things', body: GOOD }, [{ filename: 'src/a.ts', additions: 1, deletions: 0 }], {
    statusCode: 500,
  });
  assert.notEqual(r.status, 0);
});

test('with a read-only token (fork PR) the job exit code carries the verdict', async () => {
  const good = await runPolicy({ title: 'feat(app): change things', body: GOOD }, [{ filename: 'src/a.ts', additions: 1, deletions: 0 }], {
    statusCode: 403,
  });
  assert.equal(good.r.status, 0, good.r.stderr);
  assert.match(good.r.stderr, /cannot write commit statuses/);
  const bad = await runPolicy(
    { title: 'Changed stuff', body: '## Summary\n\nx\n' },
    [{ filename: 'src/a.ts', additions: 1, deletions: 0 }],
    {
      statusCode: 403,
    },
  );
  assert.equal(bad.r.status, 1);
});

test('the workflow job is not named pr-policy, may write statuses, and runs once per PR at a time', async () => {
  const dir = await tmpProject();
  await core.init(dir);
  const ci = await read(dir, '.github/workflows/agentkit-policy.yml');
  assert.doesNotMatch(ci, /^ {2}pr-policy:/m, 'a job named pr-policy would add a check run that shadows the status');
  const job = ci.slice(ci.search(/^ {2}policy:/m));
  assert.ok(ci.search(/^ {2}policy:/m) > 0, 'job renamed to policy');
  assert.match(job, /statuses: write/);
  assert.match(job, /concurrency:\s*\n\s+group: pr-policy-\$\{\{ github\.event\.pull_request\.number \}\}\s*\n\s+cancel-in-progress: true/);
  assert.match(job, /pr-policy/, 'the job still runs the pr-policy command');
});

test('an error after the pending status ends in an error status, never a stuck pending', async () => {
  // A directory as the summary path makes the append fail after the pending status went out.
  const { r, statuses } = await runPolicy(
    { title: 'feat(app): change things', body: GOOD },
    [{ filename: 'src/a.ts', additions: 1, deletions: 0 }],
    {
      summary: tmpdir(),
    },
  );
  assert.equal(r.status, 1);
  assert.deepEqual(
    statuses.map((s) => s.state),
    ['pending', 'error'],
  );
});
