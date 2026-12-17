// Contributor context: in an established repository (50 or more merged PRs), a PR by a person who is new
// (fewer than 3 merged PRs) or returning (latest merged PR more than 90 days old) is high risk, ignores yolo,
// needs an approval from an owner who is not the contributor and a "Catch-up:" line under "Brief and design".
// GitHub is a fake server in this process; it answers the contributor search query from a small model.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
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
const SLUG = 'acme-agent';
const BOT = `${SLUG}[bot]`;
const TOKEN = 'ghs_installation_token_123';
const DAY_MS = 86_400_000;
const NOW = new Date('2026-12-01T12:00:00Z');
const ago = (days: number, from = NOW) => new Date(from.getTime() - days * DAY_MS).toISOString();

const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;

const BODY = `## Summary

Adds a thing.

## Risk

Low: application code only.

## Brief and design

Goal: add refunds.
Alternatives: manual refunds (slow).
Risks: none.

## Tests and gates

- verbs/check: check: ok

## Visuals

n/a

## Review

No blocking findings.
<!-- agentkit-review {"version":1,"base":"aaa","head":"bbb","findings":[]} -->
`;
const CATCH_UP = 'Catch-up: src/cart changed since your last PR: totals moved to cents (Decisions, hard problem 3).';
const withCatchUp = (line = CATCH_UP) => BODY.replace('Risks: none.', `Risks: none.\n${line}`);

const RISK = { high: ['.github/**'], maxLowLines: 400, maxLowFiles: 25 };
const config = (owners?: string[]): Json => ({ bot: { slug: SLUG }, risk: RISK, ui: [], ...(owners ? { owners } : {}) });

const person = (merged: number, lastMergedAt: string | null) => ({ merged, lastMergedAt });

// Facts for an established repository: carol is new, erin is returning, dave and octo are active.
const facts = (over: Json = {}): Json => ({
  repoOwner: 'acme',
  mergedPrs: 50,
  people: {
    carol: person(0, null),
    erin: person(12, ago(120)),
    dave: person(8, ago(5)),
    octo: person(40, ago(1)),
    acme: person(0, null),
  },
  ...over,
});

function input(over: Json = {}): Json {
  return {
    title: 'feat(cart): add refunds',
    body: BODY,
    labels: [],
    files: [{ path: 'src/cart.ts', additions: 20, deletions: 3 }],
    reviews: [],
    botLogin: BOT,
    author: BOT,
    assignees: ['carol'],
    config: config(['@octo', '@acme/maintainers']),
    contributors: facts(),
    now: NOW,
    ...over,
  };
}

const approve = (login: string, state = 'APPROVED') => ({ login, type: 'User', state });
const flagged = (r: { tier: string; merge: string }) => r.tier === 'high' && r.merge === 'human';

// ---- facts and boundaries ----

test('contributor: without facts the rule is not evaluated', async () => {
  const { evaluate } = await policy();
  const r = evaluate(input({ contributors: undefined }));
  assert.deepEqual([r.tier, r.ok, r.merge], ['low', true, 'auto'], r.failures.join('; '));
});

test('contributor: the rule applies from 50 merged PRs in the repository, not at 49', async () => {
  const { evaluate } = await policy();
  const at49 = evaluate(input({ contributors: facts({ mergedPrs: 49 }) }));
  assert.deepEqual([at49.tier, at49.ok], ['low', true], at49.failures.join('; '));
  assert.ok(flagged(evaluate(input({ contributors: facts({ mergedPrs: 50 }) }))));
});

test('contributor: a person with 2 merged PRs is new, with 3 is not', async () => {
  const { evaluate } = await policy();
  const people = (merged: number) => facts({ people: { carol: person(merged, ago(3)) } });
  const two = evaluate(input({ contributors: people(2) }));
  assert.ok(flagged(two));
  assert.ok(
    two.reasons.some((x: string) => /carol/.test(x) && /new/.test(x)),
    two.reasons.join('; '),
  );
  const three = evaluate(input({ contributors: people(3) }));
  assert.deepEqual([three.tier, three.ok], ['low', true], three.failures.join('; '));
});

test('contributor: a latest merged PR 90 days old is active, 91 days old is returning', async () => {
  const { evaluate } = await policy();
  const last = (days: number) => facts({ people: { carol: person(10, ago(days)) } });
  const ninety = evaluate(input({ contributors: last(90) }));
  assert.deepEqual([ninety.tier, ninety.ok], ['low', true], ninety.failures.join('; '));
  const r = evaluate(input({ contributors: last(91) }));
  assert.ok(flagged(r));
  assert.ok(
    r.reasons.some((x: string) => /carol/.test(x) && /returning/.test(x)),
    r.reasons.join('; '),
  );
});

// ---- who the contributor is ----

test('contributor: a person-authored PR is judged by its author, not its assignees', async () => {
  const { evaluate } = await policy();
  const r = evaluate(input({ author: 'carol', assignees: ['dave'] }));
  assert.ok(flagged(r));
  assert.ok(r.reasons.some((x: string) => /carol/.test(x)));
  const active = evaluate(input({ author: 'dave', assignees: ['carol'] }));
  assert.deepEqual([active.tier, active.ok], ['low', true], active.failures.join('; '));
});

test('contributor: a bot PR with no assignee is unknown and treated as new', async () => {
  const { evaluate } = await policy();
  const r = evaluate(input({ assignees: [] }));
  assert.ok(flagged(r));
  assert.ok(
    r.reasons.some((x: string) => /unknown|no assignee/i.test(x)),
    r.reasons.join('; '),
  );
  const absent = evaluate(input({ assignees: undefined }));
  assert.ok(flagged(absent));
});

test('contributor: a PR by any bot is judged by its assignees who are people, even when pr.json names no bot', async () => {
  const { contributorsOf } = await import('../../src/github/contributor.ts');
  assert.deepEqual(contributorsOf('dependabot[bot]', ['carol', 'other[bot]'], ''), ['carol']);
  assert.deepEqual(contributorsOf('dependabot[bot]', [], BOT), []);
  assert.deepEqual(contributorsOf('carol', ['dave'], ''), ['carol']);
});

test('contributor: with several assignees the strictest standing applies', async () => {
  const { evaluate } = await policy();
  const r = evaluate(input({ assignees: ['dave', 'erin'] }));
  assert.ok(flagged(r));
  assert.ok(
    r.reasons.some((x: string) => /erin/.test(x) && /returning/.test(x)),
    r.reasons.join('; '),
  );
  const fine = evaluate(input({ assignees: ['dave', 'octo'] }));
  assert.deepEqual([fine.tier, fine.ok], ['low', true], fine.failures.join('; '));
});

test('contributor: a user the API reports as a bot is a bot, with or without the [bot] suffix', async () => {
  const { evaluate } = await policy();
  const r = evaluate(input({ author: 'Copilot', bots: ['Copilot'], assignees: ['carol'] }));
  assert.ok(flagged(r));
  assert.ok(
    r.reasons.some((x: string) => /@carol/.test(x)),
    r.reasons.join('; '),
  );
  assert.ok(!r.reasons.some((x: string) => /Copilot/.test(x)));
  const assignedBot = evaluate(input({ assignees: ['Copilot'], bots: ['Copilot'] }));
  assert.ok(
    assignedBot.reasons.some((x: string) => /unknown/.test(x)),
    assignedBot.reasons.join('; '),
  );
});

// ---- owners ----

test('contributor: owners are exempt, including the repository owner when pr.json names no user', async () => {
  const { evaluate } = await policy();
  const newOwner = facts({ people: { octo: person(0, null) } });
  const octo = evaluate(input({ assignees: ['octo'], contributors: newOwner }));
  assert.deepEqual([octo.tier, octo.ok], ['low', true], octo.failures.join('; '));
  for (const owners of [undefined, []]) {
    const acme = evaluate(input({ assignees: ['acme'], config: config(owners) }));
    assert.deepEqual([acme.tier, acme.ok], ['low', true], `${owners}: ${acme.failures.join('; ')}`);
    const carol = evaluate(input({ config: config(owners), body: withCatchUp(), reviews: [approve('dave')] }));
    assert.equal(carol.ok, false, 'a non-owner approval does not count');
    const byOwner = evaluate(input({ config: config(owners), body: withCatchUp(), reviews: [approve('acme')] }));
    assert.equal(byOwner.ok, true, byOwner.failures.join('; '));
  }
});

test('contributor: the approval must be the latest review state APPROVED from an owner', async () => {
  const { evaluate } = await policy();
  const body = withCatchUp();
  const none = evaluate(input({ body }));
  assert.equal(none.ok, false);
  assert.ok(
    none.failures.some((f: string) => /owner/i.test(f) && /approv/i.test(f)),
    none.failures.join('; '),
  );
  assert.equal(evaluate(input({ body, reviews: [approve('dave')] })).ok, false, 'non-owner');
  assert.equal(evaluate(input({ body, reviews: [approve('octo'), approve('octo', 'CHANGES_REQUESTED')] })).ok, false, 'withdrawn');
  assert.equal(evaluate(input({ body, reviews: [approve('octo'), approve('octo', 'COMMENTED')] })).ok, true, 'comment keeps it');
  const ok = evaluate(input({ body, reviews: [approve('octo')] }));
  assert.deepEqual([ok.tier, ok.ok, ok.merge], ['high', true, 'human'], ok.failures.join('; '));
});

test('contributor: approving your own bot-authored PR does not count, even as a team-only owner setup', async () => {
  const { evaluate } = await policy();
  const body = withCatchUp();
  const teams = config(['@acme/maintainers']);
  assert.equal(evaluate(input({ body, config: teams, reviews: [approve('carol')] })).ok, false);
  assert.equal(evaluate(input({ body, config: teams, reviews: [approve(BOT)] })).ok, false);
  const other = evaluate(input({ body, config: teams, reviews: [approve('dave')] }));
  assert.equal(other.ok, true, `team-only owners: any other person counts: ${other.failures.join('; ')}`);
  assert.equal(evaluate(input({ body, reviews: [approve('carol')] })).ok, false);
});

test('contributor: with an unknown contributor and no named user owner, no approval suffices', async () => {
  const { evaluate } = await policy();
  const body = withCatchUp();
  const org = facts({ repoOwnerType: 'Organization' });
  for (const over of [{ config: config(['@acme/maintainers']) }, { config: config(), contributors: org }]) {
    const r = evaluate(input({ ...over, body, assignees: [], reviews: [approve('dave'), approve('octo')] }));
    assert.equal(r.ok, false);
    assert.ok(
      r.failures.some((f: string) => /assign/i.test(f) && /asked/i.test(f)),
      r.failures.join('; '),
    );
  }
  const named = evaluate(input({ body, assignees: [], reviews: [approve('octo')] }));
  assert.equal(named.ok, true, `a named owner can approve an unknown contributor: ${named.failures.join('; ')}`);
});

test('contributor: an organization repository with no owners in pr.json accepts any other person; a personal one its owner', async () => {
  const { evaluate } = await policy();
  const body = withCatchUp();
  const org = facts({ repoOwnerType: 'Organization' });
  assert.equal(evaluate(input({ body, config: config(), contributors: org, reviews: [approve('dave')] })).ok, true);
  assert.equal(evaluate(input({ body, config: config(), contributors: org, reviews: [approve('carol')] })).ok, false);
  const personal = facts({ repoOwnerType: 'User' });
  assert.equal(evaluate(input({ body, config: config(), contributors: personal, reviews: [approve('dave')] })).ok, false);
  assert.equal(evaluate(input({ body, config: config(), contributors: personal, reviews: [approve('acme')] })).ok, true);
});

test('contributor: "Brief and design" needs a non-empty Catch-up line', async () => {
  const { evaluate } = await policy();
  const reviews = [approve('octo')];
  for (const body of [BODY, withCatchUp('Catch-up:'), withCatchUp('Catch-up: <what changed>'), withCatchUp('<!-- Catch-up: x -->')]) {
    const r = evaluate(input({ body, reviews }));
    assert.equal(r.ok, false);
    assert.ok(
      r.failures.some((f: string) => /Catch-up/.test(f)),
      r.failures.join('; '),
    );
  }
  assert.equal(evaluate(input({ body: withCatchUp(), reviews })).ok, true);
});

test('contributor: yolo does not apply to a new or returning person', async () => {
  const { evaluate } = await policy();
  const until = new Date(NOW.getTime() + 3 * DAY_MS).toISOString().slice(0, 10);
  const r = evaluate(input({ yoloUntil: until, body: withCatchUp() }));
  assert.deepEqual([r.yolo.active, r.tier, r.merge, r.ok], [true, 'high', 'human', false], r.failures.join('; '));
  const active = evaluate(input({ yoloUntil: until, assignees: ['dave'], files: [{ path: '.github/x.yml', additions: 1, deletions: 0 }] }));
  assert.deepEqual([active.tier, active.merge], ['high', 'auto'], 'yolo still applies to an active person');
});

// ---- kit ----

test('sync renders the catch-up step in plan and the rule in AGENTS.md', async () => {
  const dir = await tmpProject();
  await core.init(dir);
  const plan = await read(dir, '.agentkit/workflows/plan.md');
  assert.match(plan, /Catch-up:/);
  assert.match(plan, /90 days/);
  assert.match(plan, /hard-problems/);
  assert.match(await read(dir, 'AGENTS.md'), /Catch-up/);
});

test('pr-policy reruns when a PR is assigned or unassigned, so a new contributor gets a new verdict', async () => {
  const dir = await tmpProject();
  await core.init(dir);
  const ci = await read(dir, '.github/workflows/agentkit-policy.yml');
  const types = /\n {2}pull_request:\n {4}types: \[([^\]]*)\]/.exec(ci)?.[1].split(/,\s*/) ?? [];
  for (const t of ['assigned', 'unassigned']) assert.ok(types.includes(t), `${t} not in ${types.join(', ')}`);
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
    const child = spawn(process.execPath, [join(PKG_ROOT, 'src/cli.ts'), ...args], {
      cwd: opts.cwd,
      timeout: 30_000,
      env: { ...process.env, ...opts.env },
    });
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
  search: URLSearchParams;
  auth: string;
  body: Json | null;
}

// Merged PRs in the fake repository: a total, and per login the mergedAt of PRs they authored and of bot PRs
// assigned to them. Answers GitHub search query strings with repo:, is:pr, is:merged, author:, assignee: and merged:>=.
interface World {
  total: number | string;
  authored: Record<string, string[]>;
  assigned: Record<string, string[]>;
  incomplete?: boolean; // REST search reports incomplete_results
  skew?: boolean; // GraphQL counts fewer PRs in total than in the recent window
}

function search(world: World, q: string): { issueCount: number | string; nodes: Json[] } {
  assert.match(q, new RegExp(`(^|\\s)repo:${OWNER_REPO}(\\s|$)`));
  assert.match(q, /(^|\s)is:pr(\s|$)/);
  assert.match(q, /(^|\s)is:merged(\s|$)/);
  const author = /(?:^|\s)author:(\S+)/.exec(q)?.[1];
  const assignee = /(?:^|\s)assignee:(\S+)/.exec(q)?.[1];
  const since = /(?:^|\s)merged:>=(\S+)/.exec(q)?.[1];
  let dates: string[];
  if (assignee) {
    assert.equal(author, `app/${SLUG}`, q);
    dates = world.assigned[assignee] ?? [];
  } else if (author) dates = world.authored[author] ?? [];
  else return { issueCount: world.total, nodes: [] };
  if (since) dates = dates.filter((d) => d >= since);
  else if (world.skew) return { issueCount: 0, nodes: [] };
  return { issueCount: dates.length, nodes: dates.map((mergedAt) => ({ mergedAt })) };
}

const restSearch = (world: World, q: Req): [number, unknown] => [
  200,
  { total_count: search(world, q.search.get('q') ?? '').issueCount, incomplete_results: world.incomplete ?? false, items: [] },
];

// Each `alias: search(query: $var ...)` in the query is answered from `world`.
function answerSearch(world: World, body: Json | null): Json {
  const query = String(body?.query ?? '');
  const vars = (body?.variables ?? {}) as Record<string, string>;
  const data: Json = {};
  for (const m of query.matchAll(/(\w+)\s*:\s*search\(\s*query:\s*\$(\w+)/g)) data[m[1]] = search(world, vars[m[2]]);
  return { data };
}

const daysAgo = (n: number) => new Date(Date.now() - n * DAY_MS).toISOString();
const many = (n: number, days = 2) => Array.from({ length: n }, () => daysAgo(days));
const ESTABLISHED: World = { total: 60, authored: { dave: many(5), erin: many(9, 200) }, assigned: { carol: [] } };

async function fakeGitHub(route: (r: Req) => [number, unknown] | undefined) {
  const requests: Req[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const r: Req = {
        method: req.method ?? 'GET',
        path: (req.url ?? '').split('?')[0],
        search: new URL(req.url ?? '', 'http://x').searchParams,
        auth: String(req.headers.authorization ?? ''),
        body: raw ? (JSON.parse(raw) as Json) : null,
      };
      requests.push(r);
      let out: [number, unknown];
      try {
        out = route(r) ?? [404, { message: `not found: ${r.method} ${r.path}` }];
      } catch (e) {
        out = [500, { message: (e as Error).message }];
      }
      res.writeHead(out[0], { 'content-type': 'application/json' });
      res.end(JSON.stringify(out[1]));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    api: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    searches: () => requests.filter((q) => q.path === '/graphql' && /search\(/.test(String(q.body?.query))),
    automerge: () => requests.filter((q) => q.path === '/graphql' && /enablePullRequestAutoMerge/.test(String(q.body?.query))),
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

const HEAD_SHA = 'c'.repeat(40);

function pullRoutes(world: World | 'error', pr: Json, reviews: Json[]) {
  return (q: Req): [number, unknown] | undefined => {
    if (q.path === `/repos/${OWNER_REPO}/pulls/5`)
      return [
        200,
        {
          number: 5,
          node_id: 'PR_node5',
          title: 'feat(cart): add refunds',
          body: BODY,
          labels: [],
          user: { login: BOT, type: 'Bot' },
          assignees: [{ login: 'carol', type: 'User' }],
          base: { repo: { owner: { login: 'acme', type: 'User' } } },
          head: { sha: HEAD_SHA },
          ...pr,
        },
      ];
    if (q.path === `/repos/${OWNER_REPO}/pulls/5/files`) return [200, [{ filename: 'src/cart.ts', additions: 3, deletions: 1 }]];
    if (q.path === `/repos/${OWNER_REPO}/pulls/5/reviews`)
      return [200, reviews.map((r) => ({ user: { login: r.login, type: r.type }, state: r.state }))];
    if (q.method === 'POST' && q.path === `/repos/${OWNER_REPO}/statuses/${HEAD_SHA}`) return [201, {}];
    if (q.method === 'GET' && q.path === '/search/issues') return restSearch(world === 'error' ? ESTABLISHED : world, q);
    if (q.path === '/graphql' && /search\(/.test(String(q.body?.query)))
      return world === 'error' ? [200, { errors: [{ message: 'search is unavailable' }] }] : [200, answerSearch(world, q.body)];
    if (q.path === '/graphql') return [200, { data: { enablePullRequestAutoMerge: { pullRequest: { number: 5 } } } }];
    return undefined;
  };
}

async function repo(owners: string[] = ['@octo'], prJson: Json = config(owners)): Promise<string> {
  const dir = await tmpProject('shop');
  await put(dir, 'src/cart.ts', 'export const c = 1;\n');
  await put(dir, '.agentkit/pr.json', json(prJson));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'chore: initial');
  return dir;
}

async function runPolicy(world: World | 'error', pr: Json, reviews: Json[], yoloUntil = '', owners?: string[]) {
  const gh = await fakeGitHub(pullRoutes(world, pr, reviews));
  try {
    const dir = await repo(owners);
    const event = join(dir, '.git', 'event.json');
    const summary = join(dir, '.git', 'summary.md');
    await writeFile(event, json({ pull_request: { number: 5 }, repository: { full_name: OWNER_REPO } }));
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
    return { r, summary: await readFile(summary, 'utf8').catch(() => ''), statuses, gh };
  } finally {
    await gh.close();
  }
}

const today = (offset: number) => new Date(Date.now() + offset * DAY_MS).toISOString().slice(0, 10);

test('pr-policy: a new contributor on a bot PR fails under yolo, with one search query, naming the person', async () => {
  const { r, summary, statuses, gh } = await runPolicy(ESTABLISHED, {}, [approve('carol')], today(3));
  assert.equal(r.status, 0, r.stderr + summary);
  assert.equal(statuses.at(-1)?.state, 'failure');
  assert.match(summary, /carol/);
  assert.match(summary, /Catch-up/);
  assert.match(summary, /owner/i);
  assert.equal(gh.searches().length, 1, 'one GraphQL search query per run');
  assert.equal(gh.automerge().length, 0, 'yolo does not enable auto-merge');
});

test('pr-policy: in a repository with 49 merged PRs a new contributor passes, with no GraphQL query', async () => {
  const { r, summary, statuses, gh } = await runPolicy({ ...ESTABLISHED, total: 49 }, {}, []);
  assert.equal(r.status, 0, r.stderr + summary);
  assert.equal(statuses.at(-1)?.state, 'success', summary);
  assert.equal(gh.searches().length, 0);
});

test('pr-policy: a PR by a bot that pr.json does not name gets a verdict, not an error', async () => {
  const { r, summary, statuses } = await runPolicy(ESTABLISHED, { user: { login: 'dependabot[bot]' }, assignees: [] }, []);
  assert.equal(r.status, 0, r.stderr + summary);
  assert.equal(statuses.at(-1)?.state, 'failure');
  assert.match(summary, /unknown/);
});

test('pr-policy: counts bot PRs assigned to a person as theirs', async () => {
  const world = { ...ESTABLISHED, authored: { carol: many(1) }, assigned: { carol: many(2) } };
  const { r, summary, statuses } = await runPolicy(world, {}, []);
  assert.equal(r.status, 0, r.stderr + summary);
  assert.equal(statuses.at(-1)?.state, 'success', summary);
});

test('pr-policy: a returning contributor passes with an owner approval and a Catch-up line', async () => {
  const body = withCatchUp();
  const { r, summary, statuses, gh } = await runPolicy(ESTABLISHED, { body, assignees: [{ login: 'erin' }] }, [approve('octo')], today(3));
  assert.equal(r.status, 0, r.stderr + summary);
  assert.equal(statuses.at(-1)?.state, 'success', summary);
  assert.match(summary, /erin/);
  assert.match(summary, /returning/);
  assert.equal(gh.automerge().length, 0, 'a person merges it');
});

test('pr-policy: accepts Enterprise Managed User logins (name_shortcode)', async () => {
  const world = { ...ESTABLISHED, authored: { carol_acme: many(4) } };
  const active = await runPolicy(world, { assignees: [{ login: 'carol_acme' }] }, []);
  assert.equal(active.statuses.at(-1)?.state, 'success', active.summary + active.r.stderr);
  const fresh = await runPolicy(ESTABLISHED, { assignees: [{ login: 'erin_acme' }] }, []);
  assert.equal(fresh.statuses.at(-1)?.state, 'failure', fresh.r.stderr);
  assert.match(fresh.summary, /erin_acme/);
});

test('pr-policy: a login that could carry search syntax is an error verdict, never a search', async () => {
  for (const login of ['carol author:octo', 'carol"', "carol'", 'carol:x', 'repo:acme/other']) {
    const { r, statuses, gh } = await runPolicy(ESTABLISHED, { assignees: [{ login }] }, []);
    assert.notEqual(r.status, 0, login);
    assert.equal(statuses.at(-1)?.state, 'error', login);
    assert.equal(gh.searches().length, 0, login);
  }
});

test('pr-policy: incomplete or malformed search counts are an error verdict', async () => {
  for (const world of [
    { ...ESTABLISHED, incomplete: true },
    { ...ESTABLISHED, total: '60' },
    { ...ESTABLISHED, skew: true, authored: { carol: many(4) } },
  ]) {
    const { r, statuses } = await runPolicy(world, {}, []);
    assert.notEqual(r.status, 0, JSON.stringify(world));
    assert.equal(statuses.at(-1)?.state, 'error', JSON.stringify(world));
  }
});

test('pr-policy: a PR opened by a bot without the [bot] suffix is judged by its assignees', async () => {
  const pr = { user: { login: 'Copilot', type: 'Bot' }, assignees: [{ login: 'carol', type: 'User' }] };
  const { r, summary, statuses } = await runPolicy(ESTABLISHED, pr, []);
  assert.equal(r.status, 0, r.stderr + summary);
  assert.equal(statuses.at(-1)?.state, 'failure');
  assert.match(summary, /@carol is new/);
  assert.doesNotMatch(summary, /@Copilot/);
});

test('pr-policy: in an organization repository with no owners, any other person can approve', async () => {
  const pr = { body: withCatchUp(), base: { repo: { owner: { login: 'acme', type: 'Organization' } } } };
  const org = await runPolicy(ESTABLISHED, pr, [approve('dave')], '', []);
  assert.equal(org.statuses.at(-1)?.state, 'success', org.summary + org.r.stderr);
  const personal = await runPolicy(ESTABLISHED, { body: withCatchUp() }, [approve('dave')], '', []);
  assert.equal(personal.statuses.at(-1)?.state, 'failure', personal.summary);
});

test('pr-policy: an unreadable contributor history is an error verdict', async () => {
  const { r, statuses } = await runPolicy('error', {}, []);
  assert.notEqual(r.status, 0);
  assert.equal(statuses.at(-1)?.state, 'error');
  assert.match(String(statuses.at(-1)?.description), /search is unavailable|contributor/i);
});

// ---- pr status and pr create ----

const KEY = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
}).privateKey;

async function appCredentials(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'agentkit-contrib-config-'));
  await writeFile(join(dir, 'app.pem'), KEY);
  await chmod(join(dir, 'app.pem'), 0o600);
  await writeFile(join(dir, 'github-app.json'), json({ appId: 4242, privateKeyPath: join(dir, 'app.pem') }));
  return dir;
}

function appRoutes(q: Req): [number, unknown] | undefined {
  if (q.method === 'GET' && q.path === `/repos/${OWNER_REPO}/installation`) return [200, { id: 77 }];
  if (q.method === 'POST' && q.path === '/app/installations/77/access_tokens')
    return [201, { token: TOKEN, expires_at: new Date(Date.now() + 3600_000).toISOString() }];
  return undefined;
}

test('pr status shows the same contributor result as pr-policy', async () => {
  const gh = await fakeGitHub((q) => appRoutes(q) ?? pullRoutes(ESTABLISHED, {}, [])(q));
  try {
    const dir = await repo();
    const r = await cli(['pr', 'status', '--pr', '5'], {
      cwd: dir,
      env: { AGENTKIT_GITHUB_API: gh.api, AGENTKIT_CONFIG_DIR: await appCredentials(), AGENTKIT_GITHUB_REPO: OWNER_REPO },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /high risk/);
    assert.match(r.stdout, /carol/);
    assert.match(r.stdout, /Catch-up/);
  } finally {
    await gh.close();
  }
});

// Like GitHub, POST /assignees answers with the issue and silently drops logins that cannot be assigned.
async function prCreate(world: World, user: [number, unknown], opts: { prJson?: Json; pull?: Json; collaborators?: string[] } = {}) {
  const gh = await fakeGitHub((q) => {
    const app = appRoutes(q);
    if (app) return app;
    if (q.method === 'GET' && q.path === '/user') return q.auth === 'Bearer user-token' ? user : [401, { message: 'bad token' }];
    if (q.method === 'POST' && q.path === `/repos/${OWNER_REPO}/pulls`)
      return [
        201,
        {
          number: 12,
          html_url: `https://github.com/${OWNER_REPO}/pull/12`,
          node_id: 'PR_node12',
          user: { login: BOT, type: 'Bot' },
          assignees: [],
          base: { repo: { owner: { login: 'acme', type: 'User' } } },
          ...opts.pull,
        },
      ];
    if (q.method === 'POST' && q.path === `/repos/${OWNER_REPO}/issues/12/assignees`) {
      const wanted = (q.body?.assignees as string[]) ?? [];
      const kept = wanted.filter((a) => !opts.collaborators || opts.collaborators.includes(a));
      return [201, { number: 12, assignees: kept.map((login) => ({ login, type: 'User' })) }];
    }
    if (q.method === 'POST' && q.path === `/repos/${OWNER_REPO}/issues/12/labels`) return [200, []];
    if (q.method === 'GET' && q.path === '/search/issues') return restSearch(world, q);
    if (q.path === '/graphql' && /search\(/.test(String(q.body?.query))) return [200, answerSearch(world, q.body)];
    if (q.path === '/graphql') return [200, { data: { enablePullRequestAutoMerge: { pullRequest: { number: 12 } } } }];
    return undefined;
  });
  try {
    const dir = await repo(undefined, opts.prJson);
    const origin = await mkdtemp(join(tmpdir(), 'agentkit-contrib-origin-'));
    execFileSync('git', ['init', '-q', '--bare', origin]);
    git(dir, 'branch', '-M', 'main');
    git(dir, 'remote', 'add', 'origin', origin);
    git(dir, 'push', '-q', 'origin', 'main');
    git(dir, 'checkout', '-qb', 'feat/refunds');
    await put(dir, 'src/cart.ts', 'export const c = 2;\n');
    git(dir, 'commit', '-qam', 'feat(cart): add refunds');
    const bodyFile = join(dir, '.git', 'PR_BODY.md');
    await writeFile(bodyFile, BODY);
    const r = await cli(['pr', 'create', '--title', 'feat(cart): add refunds', '--body-file', bodyFile], {
      cwd: dir,
      env: {
        AGENTKIT_GITHUB_API: gh.api,
        AGENTKIT_CONFIG_DIR: await appCredentials(),
        AGENTKIT_GITHUB_REPO: OWNER_REPO,
        GH_TOKEN: 'user-token',
      },
    });
    const label = gh.requests.find((q) => q.path === `/repos/${OWNER_REPO}/issues/12/labels`);
    const assign = gh.requests.find((q) => q.path === `/repos/${OWNER_REPO}/issues/12/assignees`);
    return { r, gh, label: (label?.body?.labels as string[]) ?? [], assign };
  } finally {
    await gh.close();
  }
}

test('pr create assigns the requesting person, as the bot, from the login behind their own token', async () => {
  const { r, gh, assign, label } = await prCreate(ESTABLISHED, [200, { login: 'dave' }]);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(assign, 'assignee added');
  assert.deepEqual(assign.body?.assignees, ['dave']);
  assert.equal(assign.auth, `Bearer ${TOKEN}`);
  assert.deepEqual(label, ['risk:low']);
  assert.equal(gh.automerge().length, 1, 'active person: low risk auto-merges');
});

test('pr create labels from the diff alone and does not enable auto-merge for a new contributor', async () => {
  const { r, gh, label } = await prCreate(ESTABLISHED, [200, { login: 'carol' }]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(label, ['risk:low'], 'the label outlives the contributor verdict');
  assert.equal(gh.automerge().length, 0);
  assert.match(r.stdout, /carol/);
});

test('pr create warns and continues when it cannot tell who is asking; the PR is then unknown', async () => {
  const { r, gh, assign, label } = await prCreate(ESTABLISHED, [401, { message: 'Bad credentials' }]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /warning|could not/i);
  assert.equal(assign, undefined);
  assert.deepEqual(label, ['risk:low']);
  assert.equal(gh.automerge().length, 0);
  assert.match(r.stdout, /unknown/);
});

test('pr create treats an assignment GitHub dropped as failed: warning, unknown contributor', async () => {
  const { r, gh, assign, label } = await prCreate(ESTABLISHED, [200, { login: 'mallory' }], { collaborators: ['dave'] });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(assign, 'assignment attempted');
  assert.match(r.stderr, /warning/i);
  assert.match(r.stderr, /mallory/);
  assert.deepEqual(label, ['risk:low']);
  assert.equal(gh.automerge().length, 0);
  assert.match(r.stdout, /unknown/);
});

test('pr create with an unreadable history labels from the diff and does not enable auto-merge', async () => {
  const { r, gh, label } = await prCreate({ ...ESTABLISHED, incomplete: true }, [200, { login: 'dave' }]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(label, ['risk:low']);
  assert.equal(gh.automerge().length, 0);
  assert.match(r.stdout, /unreadable|incomplete/i);
});

test('pr create judges by the author GitHub returns, like pr-policy, when pr.json names no bot', async () => {
  const world = { ...ESTABLISHED, authored: { carol: many(1) }, assigned: { carol: many(2) } };
  const prJson = { risk: RISK, ui: [], owners: ['@octo'] };
  const { r, gh, label } = await prCreate(world, [200, { login: 'carol' }], { prJson });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(label, ['risk:low']);
  assert.equal(gh.automerge().length, 1, 'carol has 3 merged PRs counting bot PRs assigned to her');
});
