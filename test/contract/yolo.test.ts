// Yolo mode: `agentkit yolo` sets the repository variable AGENTKIT_YOLO_UNTIL. While that date has not passed,
// pr-policy lets a high-risk PR merge itself once checks pass, except PRs that touch harness and policy paths.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import * as core from '../../src/core/index.ts';
import { PKG_ROOT } from '../../src/paths.ts';
import { read, tmpProject } from '../core/helpers.ts';

type Json = Record<string, unknown>;
// biome-ignore lint/suspicious/noExplicitAny: module surface added by this change
const policy = (): Promise<any> => import('../../src/github/policy.ts');

const OWNER_REPO = 'acme/shop';
const BOT = 'acme-agent[bot]';
const VAR = `/repos/${OWNER_REPO}/actions/variables`;

const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;
// YYYY-MM-DD in UTC, `offset` days from `from`.
const day = (offset: number, from = new Date()) => new Date(from.getTime() + offset * 86_400_000).toISOString().slice(0, 10);

const RISK = { high: ['.github/**', 'package.json', 'src/payments/**'], maxLowLines: 400, maxLowFiles: 25 };
const config = (yolo?: Json): Json => ({ bot: { slug: 'acme-agent' }, risk: RISK, ui: ['src/ui/**'], ...(yolo ? { yolo } : {}) });

const BODY = `## Summary

Adds a thing.

## Risk

High: payments code.

## Brief and design

Goal: self-merge high-risk PRs in yolo mode.
Alternatives: a permanent bypass (no expiry).
Risks: none.

## Tests and gates

- verbs/check: check: ok

## Visuals

n/a

## Review

No blocking findings.
<!-- agentkit-review {"version":1,"base":"aaa","head":"bbb","findings":[]} -->
`;

const file = (path: string) => ({ path, additions: 3, deletions: 1 });

function input(over: Json = {}): Json {
  return {
    title: 'feat(payments): add refunds',
    body: BODY,
    labels: [],
    files: [file('src/payments/refund.ts')],
    reviews: [],
    botLogin: BOT,
    config: config(),
    yoloUntil: day(3),
    ...over,
  };
}

// ---- policy ----

test('yolo: a high-risk PR outside protected paths passes without approval and merges itself; the tier stays high', async () => {
  const { evaluate } = await policy();
  const r = evaluate(input());
  assert.deepEqual([r.tier, r.ok, r.merge, r.yolo.active], ['high', true, 'auto', true], r.failures.join('; '));
});

test('yolo: protected harness and policy paths, and paths in pr.json yolo.keep, still need a person', async () => {
  const { evaluate, YOLO_PROTECTED } = await policy();
  for (const p of ['pr.json', 'deps.json', 'workflows', 'CODEOWNERS', '.githooks', '.claude', 'verbs', 'AGENTS.md']) {
    assert.ok(
      YOLO_PROTECTED.some((g: string) => g.includes(p)),
      `${p} missing from YOLO_PROTECTED`,
    );
  }
  for (const path of [
    '.agentkit/pr.json',
    '.agentkit/deps.json',
    '.github/workflows/ci.yml',
    '.githooks/pre-push',
    '.claude/settings.json',
    'verbs/check',
  ]) {
    const r = evaluate(input({ files: [file('src/payments/refund.ts'), file(path)] }));
    assert.deepEqual([r.merge, r.ok], ['human', false], path);
    assert.ok(
      r.failures.some((f: string) => /approv/i.test(f)),
      `${path}: ${r.failures.join('; ')}`,
    );
  }
  const kept = evaluate(input({ config: config({ keep: ['src/payments/**'] }) }));
  assert.deepEqual([kept.merge, kept.ok], ['human', false]);
  const approved = evaluate(input({ files: [file('verbs/check')], reviews: [{ login: 'octo', type: 'User', state: 'APPROVED' }] }));
  assert.equal(approved.ok, true, approved.failures.join('; '));
});

test('yolo: unset, expired, more than 30 days out or invalid leaves high risk waiting for a person', async () => {
  const { evaluate, YOLO_MAX_DAYS } = await policy();
  assert.equal(YOLO_MAX_DAYS, 30);
  const now = new Date('2026-12-01T12:00:00Z');
  for (const [until, re] of [
    [undefined, /off/i],
    ['', /off/i],
    ['2026-11-30', /expired/i],
    [day(31, now), /30 days/],
    ['next week', /invalid|YYYY-MM-DD/i],
  ] as const) {
    const r = evaluate(input({ now, yoloUntil: until }));
    assert.deepEqual([r.yolo.active, r.merge, r.ok], [false, 'human', false], String(until));
    assert.match(r.yolo.reason, re);
  }
  assert.equal(evaluate(input({ now, yoloUntil: day(30, now) })).yolo.active, true);
});

test('yolo: until is inclusive through the end of that day in UTC, and now defaults to the current time', async () => {
  const { evaluate } = await policy();
  assert.equal(evaluate(input({ yoloUntil: '2026-12-06', now: new Date('2026-12-06T23:59:59Z') })).yolo.active, true);
  assert.equal(evaluate(input({ yoloUntil: '2026-12-06', now: new Date('2026-12-07T00:00:00Z') })).yolo.active, false);
  assert.equal(evaluate(input({ yoloUntil: day(0) })).yolo.active, true);
});

test('yolo: never skips title, template, review-record or visuals checks', async () => {
  const { evaluate } = await policy();
  const fail = (over: Json, re: RegExp) => {
    const r = evaluate(input(over));
    assert.equal(r.ok, false, `expected failure for ${re}`);
    assert.ok(
      r.failures.some((f: string) => re.test(f)),
      `${re} not in: ${r.failures.join('; ')}`,
    );
  };
  fail({ title: 'Added refunds' }, /title/i);
  fail({ body: BODY.replace(/<!-- agentkit-review .* -->/, '') }, /review record/i);
  fail({ body: BODY.replace(/## Tests and gates[\s\S]*?(?=## Visuals)/, '') }, /Tests and gates/);
  fail({ files: [file('src/ui/refund.tsx'), file('src/payments/refund.ts')] }, /visual/i);
});

test('without yolo, low risk merges itself and high risk waits for a person', async () => {
  const { evaluate } = await policy();
  const low = evaluate(input({ yoloUntil: undefined, files: [file('src/app.ts')] }));
  assert.deepEqual([low.tier, low.merge, low.yolo.active], ['low', 'auto', false]);
  const high = evaluate(input({ yoloUntil: undefined }));
  assert.deepEqual([high.tier, high.merge, high.ok], ['high', 'human', false]);
});

// ---- sync ----

test('CODEOWNERS covers protected paths, pr.json yolo.keep and ALWAYS_HIGH, not other high-risk paths', async () => {
  const { YOLO_PROTECTED, ALWAYS_HIGH } = await policy();
  const dir = await tmpProject();
  await mkdir(join(dir, '.agentkit'), { recursive: true });
  await writeFile(join(dir, '.agentkit/pr.json'), json({ ...config({ keep: ['src/payments/**'] }), owners: ['@octo'] }));
  await core.init(dir);
  const patterns = (await read(dir, '.github/CODEOWNERS'))
    .split('\n')
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => l.replace(/ @octo$/, ''));
  const anchor = (p: string) => (p.startsWith('**/') || p.startsWith('/') ? p : `/${p}`);
  assert.deepEqual(new Set(patterns), new Set([...YOLO_PROTECTED, ...ALWAYS_HIGH, 'src/payments/**'].map(anchor)));
  assert.ok(!patterns.includes('/package.json'), 'non-protected high-risk path left in CODEOWNERS');
});

test('sync passes the yolo variable to pr-policy, lets it enable auto-merge, and denies agents the yolo switch', async () => {
  const dir = await tmpProject();
  await core.init(dir);
  const ci = await read(dir, '.github/workflows/agentkit-policy.yml');
  const job = ci.slice(ci.search(/^ {2}policy:/m));
  assert.match(job, /AGENTKIT_YOLO_UNTIL: \$\{\{ vars\.AGENTKIT_YOLO_UNTIL \}\}/);
  assert.match(job, /pull-requests: write/);
  const deny = JSON.parse(await read(dir, '.claude/settings.json')).permissions.deny as string[];
  for (const rule of ['Bash(agentkit yolo:*)', 'Bash(gh variable:*)']) assert.ok(deny.includes(rule), `${rule} not denied`);
});

// ---- CLI against a fake GitHub ----

function git(dir: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
    { encoding: 'utf8' },
  ).trim();
}

async function put(dir: string, rel: string, content: string): Promise<void> {
  await mkdir(dirname(join(dir, rel)), { recursive: true });
  await writeFile(join(dir, rel), content);
}

function cli(
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(PKG_ROOT, 'src/cli.ts'), ...args], { cwd: opts.cwd, env: { ...process.env, ...opts.env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

interface Req {
  method: string;
  path: string;
  auth: string;
  body: Json | null;
}

// Routes return [status, body]; anything unrouted is a 404.
async function fakeGitHub(route: (r: Req) => [number, unknown] | undefined) {
  const requests: Req[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const r: Req = {
        method: req.method ?? 'GET',
        path: (req.url ?? '').split('?')[0],
        auth: String(req.headers.authorization ?? ''),
        body: raw ? (JSON.parse(raw) as Json) : null,
      };
      requests.push(r);
      const [status, body] = route(r) ?? [404, { message: `not found: ${r.method} ${r.path}` }];
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    api: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    writes: () => requests.filter((q) => q.method !== 'GET'),
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

async function repo(prConfig: Json): Promise<string> {
  const dir = await tmpProject('shop');
  await put(dir, 'src/payments/refund.ts', 'export const r = 1;\n');
  await put(dir, '.agentkit/pr.json', json(prConfig));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'chore: initial');
  return dir;
}

const userEnv = (api: string): NodeJS.ProcessEnv => ({
  AGENTKIT_GITHUB_API: api,
  AGENTKIT_GITHUB_REPO: OWNER_REPO,
  GH_TOKEN: 'user-token',
});

test('agentkit yolo 7d creates the variable with the date 7 days out, as the user; a rerun updates it', async () => {
  let current: string | null = null;
  const gh = await fakeGitHub((q) => {
    if (q.method === 'GET' && q.path === `${VAR}/AGENTKIT_YOLO_UNTIL`)
      return current ? [200, { name: 'AGENTKIT_YOLO_UNTIL', value: current }] : [404, { message: 'Not Found' }];
    if (q.method === 'POST' && q.path === VAR) {
      current = String(q.body?.value);
      return [201, {}];
    }
    if (q.method === 'PATCH' && q.path === `${VAR}/AGENTKIT_YOLO_UNTIL`) {
      current = String(q.body?.value);
      return [204, {}];
    }
    return undefined;
  });
  try {
    const dir = await repo(config());
    const r = await cli(['yolo', '7d'], { cwd: dir, env: userEnv(gh.api) });
    assert.equal(r.status, 0, r.stderr);
    const create = gh.writes()[0];
    assert.deepEqual([create.method, create.path, create.body], ['POST', VAR, { name: 'AGENTKIT_YOLO_UNTIL', value: day(7) }]);
    assert.ok(
      gh.requests.every((q) => q.auth === 'Bearer user-token'),
      'uses the user token, not the app',
    );
    assert.match(r.stdout, new RegExp(`until ${day(7)}`));
    const again = await cli(['yolo', day(2)], { cwd: dir, env: userEnv(gh.api) });
    assert.equal(again.status, 0, again.stderr);
    assert.deepEqual(gh.writes().at(-1)?.method, 'PATCH');
    assert.equal(current, day(2));
  } finally {
    await gh.close();
  }
});

test('agentkit yolo prints the state, and yolo off deletes the variable', async () => {
  const gh = await fakeGitHub((q) => {
    if (q.method === 'GET' && q.path === `${VAR}/AGENTKIT_YOLO_UNTIL`) return [200, { name: 'AGENTKIT_YOLO_UNTIL', value: day(4) }];
    if (q.method === 'DELETE' && q.path === `${VAR}/AGENTKIT_YOLO_UNTIL`) return [204, {}];
    return undefined;
  });
  try {
    const dir = await repo(config());
    const status = await cli(['yolo'], { cwd: dir, env: userEnv(gh.api) });
    assert.equal(status.status, 0, status.stderr);
    assert.match(status.stdout, new RegExp(`on until ${day(4)}`));
    assert.equal(gh.writes().length, 0);
    const off = await cli(['yolo', 'off'], { cwd: dir, env: userEnv(gh.api) });
    assert.equal(off.status, 0, off.stderr);
    assert.deepEqual(
      gh.writes().map((q) => [q.method, q.path]),
      [['DELETE', `${VAR}/AGENTKIT_YOLO_UNTIL`]],
    );
    assert.match(off.stdout, /off/i);
  } finally {
    await gh.close();
  }
});

test('agentkit yolo refuses more than 30 days, a past date or a bad argument before touching GitHub', async () => {
  const gh = await fakeGitHub(() => undefined);
  try {
    const dir = await repo(config());
    for (const arg of ['31d', day(-1), 'forever']) {
      const r = await cli(['yolo', arg], { cwd: dir, env: userEnv(gh.api) });
      assert.notEqual(r.status, 0, arg);
      assert.match(r.stderr, /30 days|past|YYYY-MM-DD|<days>d/i, arg);
    }
    assert.equal(gh.requests.length, 0);
  } finally {
    await gh.close();
  }
});

const HEAD_SHA = 'b'.repeat(40);

async function runPolicy(files: Json[], yoloUntil: string) {
  const gh = await fakeGitHub((q) => {
    if (q.path === `/repos/${OWNER_REPO}/pulls/5`)
      return [
        200,
        {
          number: 5,
          node_id: 'PR_node5',
          title: 'feat(payments): add refunds',
          body: BODY,
          labels: [{ name: 'risk:high' }],
          user: { login: BOT },
          head: { sha: HEAD_SHA },
        },
      ];
    if (q.method === 'POST' && q.path === `/repos/${OWNER_REPO}/statuses/${HEAD_SHA}`) return [201, {}];
    if (q.path === `/repos/${OWNER_REPO}/pulls/5/files`) return [200, files];
    if (q.path === `/repos/${OWNER_REPO}/pulls/5/reviews`) return [200, []];
    // Contributor history: no merged PRs, so the repository is not established and the contributor rule is off.
    if (q.method === 'GET' && q.path === '/search/issues') return [200, { total_count: 0, incomplete_results: false, items: [] }];
    if (q.path === '/graphql') return [200, { data: { enablePullRequestAutoMerge: { pullRequest: { number: 5 } } } }];
    return undefined;
  });
  try {
    const dir = await repo(config());
    const event = join(dir, '.git', 'event.json');
    const summary = join(dir, '.git', 'summary.md');
    await writeFile(event, json({ pull_request: { number: 5, title: 'x', body: '', labels: [] }, repository: { full_name: OWNER_REPO } }));
    const r = await cli(['pr-policy'], {
      cwd: dir,
      env: {
        AGENTKIT_GITHUB_API: gh.api,
        GITHUB_TOKEN: 'ci-token',
        GITHUB_EVENT_PATH: event,
        GITHUB_STEP_SUMMARY: summary,
        AGENTKIT_YOLO_UNTIL: yoloUntil,
      },
    });
    const statuses = gh.requests.filter((q) => q.method === 'POST' && q.path.includes('/statuses/')).map((q) => q.body as Json);
    return { r, summary: await readFile(summary, 'utf8').catch(() => ''), requests: gh.requests, statuses };
  } finally {
    await gh.close();
  }
}

test('pr-policy with yolo on passes a high-risk PR without approval, enables squash auto-merge and says so', async () => {
  const { r, summary, requests, statuses } = await runPolicy([{ filename: 'src/payments/refund.ts', additions: 3, deletions: 1 }], day(3));
  assert.equal(r.status, 0, r.stderr + summary);
  assert.equal(statuses.at(-1)?.state, 'success');
  assert.match(summary, new RegExp(`yolo.*until ${day(3)}`, 'i'));
  const auto = requests.find((q) => q.path === '/graphql');
  assert.ok(auto, 'auto-merge requested');
  assert.match(JSON.stringify(auto.body), /enablePullRequestAutoMerge/);
  assert.match(JSON.stringify(auto.body), /SQUASH/);
  assert.match(JSON.stringify(auto.body), /PR_node5/);
});

test('pr-policy with yolo on fails a PR touching a protected path and does not enable auto-merge', async () => {
  const { r, summary, requests, statuses } = await runPolicy(
    [
      { filename: 'src/payments/refund.ts', additions: 3, deletions: 1 },
      { filename: 'verbs/check', additions: 1, deletions: 1 },
    ],
    day(3),
  );
  assert.equal(r.status, 0, r.stderr);
  assert.equal(statuses.at(-1)?.state, 'failure');
  assert.match(summary, /approv/i);
  assert.match(summary, /protected/i);
  assert.equal(
    requests.some((q) => q.path === '/graphql'),
    false,
  );
});
