// Boundary suite for the PR workflow: risk policy, commit naming, GitHub App tokens, `agentkit pr`
// commands, the pr-policy CI entry, `agentkit github setup`, and kit rendering. GitHub is a fake
// server in this process; git remotes are local bare repositories.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import * as core from '../../src/core/index.ts';
import { PKG_ROOT } from '../../src/paths.ts';
import { exists, isExecutable, read, tmpKit, tmpProject } from '../core/helpers.ts';

type Json = Record<string, unknown>;
// biome-ignore lint/suspicious/noExplicitAny: modules do not exist until execute
const policy = (): Promise<any> => import('../../src/github/policy.ts');

const APP_ID = 4242;
const OWNER_REPO = 'acme/shop';
const SLUG = 'acme-agent';
const BOT = `${SLUG}[bot]`;
const TOKEN = 'ghs_installation_token_123';
const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const tmp = (p: string) => mkdtemp(join(tmpdir(), `agentkit-pr-${p}-`));
const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;

function git(dir: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
    {
      encoding: 'utf8',
    },
  ).trim();
}

async function put(dir: string, rel: string, content: string): Promise<void> {
  await mkdir(dirname(join(dir, rel)), { recursive: true });
  await writeFile(join(dir, rel), content);
}

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
}

function cli(args: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv }): Promise<Run> {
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

// ---- fake GitHub ----

interface Req {
  method: string;
  path: string;
  auth: string;
  body: Json | null;
}

type Handler = (req: Req) => { status?: number; body?: unknown } | undefined;

function verifyJwt(auth: string): Json | null {
  // Split, not a regex: a backtracking pattern on request input is a slow-regex risk even in a fake.
  if (!auth.startsWith('Bearer ')) return null;
  const parts = auth.slice('Bearer '.length).split('.');
  if (parts.length !== 3 || parts.some((p) => p === '')) return null;
  const [header, payload, signature] = parts;
  const ok = createVerify('RSA-SHA256').update(`${header}.${payload}`).verify(publicKey, Buffer.from(signature, 'base64url'));
  if (!ok) return null;
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Json;
}

async function fakeGitHub(extra: Handler = () => undefined) {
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
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      const custom = extra(r);
      if (custom) return send(custom.status ?? 200, custom.body ?? {});
      // App authentication: JWT signed with the app key, then an installation token.
      if (r.method === 'GET' && r.path === `/repos/${OWNER_REPO}/installation`) {
        const claims = verifyJwt(r.auth);
        if (!claims || (claims.iss !== String(APP_ID) && claims.iss !== APP_ID)) return send(401, { message: 'bad jwt' });
        if (Number(claims.exp) - Number(claims.iat) > 600) return send(401, { message: 'jwt too long-lived' });
        return send(200, { id: 77 });
      }
      if (r.method === 'POST' && r.path === '/app/installations/77/access_tokens') {
        if (!verifyJwt(r.auth)) return send(401, { message: 'bad jwt' });
        return send(201, { token: TOKEN, expires_at: new Date(Date.now() + 3600_000).toISOString() });
      }
      if (r.method === 'GET' && r.path === `/apps/${SLUG}`) return send(200, { id: APP_ID, slug: SLUG });
      if (r.method === 'GET' && r.path === `/users/${encodeURIComponent(BOT)}`) return send(200, { id: 9001, login: BOT, type: 'Bot' });
      if (r.method === 'POST' && r.path === `/repos/${OWNER_REPO}/pulls`)
        return send(201, { number: 12, html_url: `https://github.com/${OWNER_REPO}/pull/12`, node_id: 'PR_node12' });
      if (r.method === 'POST' && r.path === `/repos/${OWNER_REPO}/issues/12/labels`) return send(200, []);
      // Contributor history: no merged PRs, so the repository is not established and the contributor rule is off.
      if (r.method === 'GET' && r.path === '/search/issues') return send(200, { total_count: 0, incomplete_results: false, items: [] });
      if (r.method === 'POST' && r.path === '/graphql')
        return send(200, { data: { enablePullRequestAutoMerge: { pullRequest: { number: 12 } } } });
      if (r.method === 'PUT' && r.path.startsWith(`/repos/${OWNER_REPO}/contents/`)) return send(201, { content: { path: r.path } });
      send(404, { message: `not found: ${r.method} ${r.path}` });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    api,
    requests,
    writes: () => requests.filter((r) => r.method !== 'GET'),
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

// Files under `dirs` whose content contains `needle`; grep exits 1 when nothing matches.
function filesContaining(needle: string, dirs: string[]): string[] {
  try {
    return execFileSync('grep', ['-rlsF', needle, ...dirs], { encoding: 'utf8' })
      .trim()
      .split('\n')
      .filter(Boolean);
  } catch (e) {
    if ((e as { status?: number }).status === 1 || (e as { status?: number }).status === 2) return [];
    throw e;
  }
}

async function appCredentials(mode = 0o600): Promise<string> {
  const dir = await tmp('config');
  await writeFile(join(dir, 'app.pem'), privateKey);
  await chmod(join(dir, 'app.pem'), mode);
  await writeFile(join(dir, 'github-app.json'), json({ appId: APP_ID, privateKeyPath: join(dir, 'app.pem') }));
  return dir;
}

// A project with a bare origin, main pushed, and a feature branch with one change.
async function repoWithBranch(change: Record<string, string>): Promise<string> {
  const dir = await tmpProject('shop');
  const origin = await mkdtemp(join(tmpdir(), 'agentkit-pr-origin-'));
  execFileSync('git', ['init', '-q', '--bare', origin]);
  await put(dir, 'README.md', 'shop\n');
  await put(dir, 'src/app.ts', 'export const a = 1;\n');
  await put(
    dir,
    '.agentkit/pr.json',
    json({ bot: { slug: SLUG }, risk: { high: ['.github/**', 'package.json'], maxLowLines: 400, maxLowFiles: 25 }, ui: ['src/ui/**'] }),
  );
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'chore: initial');
  git(dir, 'branch', '-M', 'main');
  git(dir, 'remote', 'add', 'origin', origin);
  git(dir, 'push', '-q', 'origin', 'main');
  git(dir, 'checkout', '-qb', 'feat/change');
  for (const [rel, content] of Object.entries(change)) await put(dir, rel, content);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'feat: change things');
  return dir;
}

const BODY = `## Summary

Adds a thing.

## Risk

Low: application code only.

## Brief and design

Goal: open and update PRs from the CLI.
Alternatives: call the GitHub UI by hand (not repeatable).
Risks: none.

## Tests and gates

- verbs/check: check: ok

## Visuals

n/a

## Review

No blocking findings.
<!-- agentkit-review {"version":1,"base":"aaa","head":"bbb","findings":[]} -->
`;

// ---- policy ----

const CONFIG = {
  bot: { slug: SLUG },
  risk: { high: ['.github/**', 'package.json', '**/migrations/**'], maxLowLines: 400, maxLowFiles: 25 },
  ui: ['src/ui/**'],
};

function input(over: Json = {}): Json {
  return {
    title: 'feat(cart): add discount codes',
    body: BODY,
    labels: [],
    files: [{ path: 'src/cart.ts', additions: 20, deletions: 3 }],
    reviews: [],
    botLogin: BOT,
    config: CONFIG,
    ...over,
  };
}

test('policy: a small low-risk PR with a clean review passes without approval', async () => {
  const { evaluate } = await policy();
  const r = evaluate(input());
  assert.deepEqual([r.tier, r.ok, r.failures], ['low', true, []]);
});

test('policy: tier is high for risky paths, size, a risk:high label or an open blocking finding; risk:low is ignored', async () => {
  const { evaluate } = await policy();
  const high = (over: Json) => evaluate(input(over)).tier;
  assert.equal(high({ files: [{ path: '.github/workflows/ci.yml', additions: 1, deletions: 0 }] }), 'high');
  assert.equal(high({ files: [{ path: 'db/migrations/001.sql', additions: 1, deletions: 0 }] }), 'high');
  assert.equal(high({ files: [{ path: 'src/a.ts', additions: 401, deletions: 0 }] }), 'high');
  assert.equal(high({ files: Array.from({ length: 26 }, (_, i) => ({ path: `src/f${i}.ts`, additions: 1, deletions: 0 })) }), 'high');
  assert.equal(high({ labels: ['risk:high'] }), 'high');
  assert.equal(high({ labels: ['risk:low'], files: [{ path: 'package.json', additions: 1, deletions: 1 }] }), 'high');
  const open = BODY.replace(
    '"findings":[]',
    '"findings":[{"id":"f1","severity":"blocking","file":"src/cart.ts","claim":"x","evidence":"y","resolution":{"kind":"fixed","commit":"c1"},"recheck":"open"}]',
  );
  const r = evaluate(input({ body: open }));
  assert.equal(r.tier, 'high');
  assert.ok(
    r.reasons.some((x: string) => /blocking/.test(x)),
    r.reasons.join('; '),
  );
});

test('policy: high tier passes only with an approving review from a person, not the bot', async () => {
  const { evaluate } = await policy();
  const files = [{ path: '.github/workflows/ci.yml', additions: 1, deletions: 0 }];
  const none = evaluate(input({ files }));
  assert.equal(none.ok, false);
  assert.ok(
    none.failures.some((f: string) => /approv/i.test(f)),
    none.failures.join('; '),
  );
  assert.equal(evaluate(input({ files, reviews: [{ login: BOT, type: 'Bot', state: 'APPROVED' }] })).ok, false);
  assert.equal(evaluate(input({ files, reviews: [{ login: 'octo', type: 'User', state: 'COMMENTED' }] })).ok, false);
  assert.equal(evaluate(input({ files, reviews: [{ login: 'octo', type: 'User', state: 'APPROVED' }] })).ok, true);
});

test('policy: reports naming, template, review-record and visuals failures', async () => {
  const { evaluate } = await policy();
  const fail = (over: Json, re: RegExp) => {
    const r = evaluate(input(over));
    assert.equal(r.ok, false, `expected failure for ${re}`);
    assert.ok(
      r.failures.some((f: string) => re.test(f)),
      `${re} not in: ${r.failures.join('; ')}`,
    );
  };
  fail({ title: 'Added discount codes' }, /title/i);
  fail({ title: `feat: ${'x'.repeat(80)}` }, /72/);
  fail({ body: BODY.replace(/## Tests and gates[\s\S]*?(?=## Visuals)/, '') }, /Tests and gates/);
  fail({ body: BODY.replace(/<!-- agentkit-review .* -->/, '') }, /review record/i);
  fail(
    { body: BODY.replace('"findings":[]', '"findings":[{"id":"f1","severity":"blocking","file":"a","claim":"x","evidence":"y"}]') },
    /f1.*resolution|resolution.*f1/i,
  );
  fail(
    {
      body: BODY.replace(
        '"findings":[]',
        '"findings":[{"id":"f2","severity":"blocking","file":"a","claim":"x","evidence":"y","resolution":{"kind":"fixed","commit":"c"}}]',
      ),
    },
    /f2.*recheck|recheck.*f2/i,
  );
  fail({ files: [{ path: 'src/ui/cart.tsx', additions: 5, deletions: 1 }] }, /visual/i);
  const withVisuals = BODY.replace(
    '## Visuals\n\nn/a',
    '## Visuals\n\nBefore: ![before](https://x/b.png)\nAfter: ![after](https://x/a.png)',
  );
  assert.equal(evaluate(input({ files: [{ path: 'src/ui/cart.tsx', additions: 5, deletions: 1 }], body: withVisuals })).ok, true);
  const dismissed = BODY.replace(
    '"findings":[]',
    '"findings":[{"id":"f3","severity":"blocking","file":"a","claim":"x","evidence":"y","resolution":{"kind":"dismissed","reason":"intended"}}]',
  );
  assert.equal(evaluate(input({ body: dismissed })).ok, true);
});

// ---- commit naming ----

test('commit-msg hook enforces Conventional Commits', async () => {
  const dir = await tmpProject();
  await core.init(dir);
  assert.ok(await isExecutable(dir, '.githooks/commit-msg'));
  const check = async (msg: string) => {
    const f = join(dir, '.git', 'MSG');
    await writeFile(f, `${msg}\n\nbody\n`);
    return execFileSync('sh', ['-c', `.githooks/commit-msg ${f} >/dev/null 2>&1; echo $?`], { cwd: dir, encoding: 'utf8' }).trim();
  };
  assert.equal(await check('added stuff'), '1');
  assert.equal(await check(`feat: ${'x'.repeat(70)}`), '1');
  assert.equal(await check('feat(ui): add architecture view'), '0');
  assert.equal(await check('fix!: drop legacy flag'), '0');
  assert.equal(await check("Merge branch 'main' into feat/x"), '0');
  assert.equal(await check('fixup! feat(ui): add architecture view'), '0');
});

// ---- app tokens ----

test('github token mints an installation token from the app key and never writes it to disk', async () => {
  const gh = await fakeGitHub();
  const config = await appCredentials();
  const dir = await repoWithBranch({ 'src/app.ts': 'export const a = 2;\n' });
  try {
    const r = await cli(['github', 'token'], {
      cwd: dir,
      env: { AGENTKIT_GITHUB_API: gh.api, AGENTKIT_CONFIG_DIR: config, AGENTKIT_GITHUB_REPO: OWNER_REPO },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), TOKEN);
    assert.ok(gh.requests.some((q) => q.path === '/app/installations/77/access_tokens'));
    assert.deepEqual(filesContaining(TOKEN, [config, dir, join(process.env.HOME ?? '', '.cache', 'agentkit')]), []);
  } finally {
    await gh.close();
  }
});

test('github token refuses a private key readable by others', async () => {
  const gh = await fakeGitHub();
  const config = await appCredentials(0o644);
  const dir = await repoWithBranch({});
  try {
    const r = await cli(['github', 'token'], {
      cwd: dir,
      env: { AGENTKIT_GITHUB_API: gh.api, AGENTKIT_CONFIG_DIR: config, AGENTKIT_GITHUB_REPO: OWNER_REPO },
    });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /0600|permission/i);
    assert.equal(gh.requests.length, 0);
  } finally {
    await gh.close();
  }
});

// ---- pr commands ----

async function prCreate(change: Record<string, string>, body = BODY) {
  const gh = await fakeGitHub();
  const config = await appCredentials();
  const dir = await repoWithBranch(change);
  const bodyFile = join(dir, '.git', 'PR_BODY.md');
  await writeFile(bodyFile, body);
  // GH_TOKEN: pr create looks up its user; without it the real `gh` login would reach the fake server.
  const env = { AGENTKIT_GITHUB_API: gh.api, AGENTKIT_CONFIG_DIR: config, AGENTKIT_GITHUB_REPO: OWNER_REPO, GH_TOKEN: 'user-token' };
  const r = await cli(['pr', 'create', '--title', 'feat(app): change things', '--body-file', bodyFile], { cwd: dir, env });
  await gh.close();
  return { r, gh, dir };
}

test('pr create pushes, opens the PR as the bot, labels low risk and enables squash auto-merge', async () => {
  const { r, gh, dir } = await prCreate({ 'src/app.ts': 'export const a = 2;\n' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /pull\/12/);
  assert.match(git(dir, 'ls-remote', 'origin', 'feat/change'), /refs\/heads\/feat\/change/);
  const open = gh.requests.find((q) => q.method === 'POST' && q.path === `/repos/${OWNER_REPO}/pulls`);
  assert.ok(open, 'PR opened');
  assert.equal(open.auth, `Bearer ${TOKEN}`);
  assert.deepEqual([open.body?.title, open.body?.head, open.body?.base], ['feat(app): change things', 'feat/change', 'main']);
  assert.match(String(open.body?.body), /## Review/);
  const label = gh.requests.find((q) => q.path === `/repos/${OWNER_REPO}/issues/12/labels`);
  assert.deepEqual(label?.body?.labels, ['risk:low']);
  const auto = gh.requests.find((q) => q.path === '/graphql');
  assert.ok(auto, 'auto-merge requested');
  assert.match(JSON.stringify(auto.body), /enablePullRequestAutoMerge/);
  assert.match(JSON.stringify(auto.body), /SQUASH/);
});

test('pr create on a high-risk change labels it and does not enable auto-merge', async () => {
  const { r, gh } = await prCreate({ '.github/workflows/ci.yml': 'on: push\n' });
  assert.equal(r.status, 0, r.stderr);
  const label = gh.requests.find((q) => q.path === `/repos/${OWNER_REPO}/issues/12/labels`);
  assert.deepEqual(label?.body?.labels, ['risk:high']);
  assert.equal(
    gh.requests.some((q) => q.path === '/graphql'),
    false,
  );
  assert.match(r.stdout, /approv/i);
});

test('pr create refuses a body missing template sections before touching GitHub', async () => {
  const { r, gh } = await prCreate({ 'src/app.ts': 'export const a = 3;\n' }, '## Summary\n\nshort\n');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Risk/);
  assert.match(r.stderr, /Review/);
  assert.equal(gh.writes().length, 0);
});

test('pr assets takes an absolute path outside the repository', async () => {
  const gh = await fakeGitHub();
  const config = await appCredentials();
  const dir = await repoWithBranch({});
  const outside = join(await mkdtemp(join(tmpdir(), 'agentkit-shot-')), 'shot.png');
  await writeFile(outside, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  try {
    const r = await cli(['pr', 'assets', outside, '--pr', '12'], {
      cwd: dir,
      env: { AGENTKIT_GITHUB_API: gh.api, AGENTKIT_CONFIG_DIR: config, AGENTKIT_GITHUB_REPO: OWNER_REPO },
    });
    assert.equal(r.status, 0, r.stderr);
    const puts = gh.requests.filter((q) => q.method === 'PUT').map((q) => q.path);
    assert.deepEqual(puts, [`/repos/${OWNER_REPO}/contents/pr-12/shot.png`]);
  } finally {
    await gh.close();
  }
});

test('pr assets uploads to the pr-assets branch and prints inline image links', async () => {
  const gh = await fakeGitHub();
  const config = await appCredentials();
  const dir = await repoWithBranch({});
  await writeFile(join(dir, 'before.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await writeFile(join(dir, 'flow.gif'), Buffer.from('GIF89a'));
  try {
    const r = await cli(['pr', 'assets', 'before.png', 'flow.gif', '--pr', '12'], {
      cwd: dir,
      env: { AGENTKIT_GITHUB_API: gh.api, AGENTKIT_CONFIG_DIR: config, AGENTKIT_GITHUB_REPO: OWNER_REPO },
    });
    assert.equal(r.status, 0, r.stderr);
    const puts = gh.requests.filter((q) => q.method === 'PUT');
    assert.deepEqual(
      puts.map((q) => q.path),
      [`/repos/${OWNER_REPO}/contents/pr-12/before.png`, `/repos/${OWNER_REPO}/contents/pr-12/flow.gif`],
    );
    for (const q of puts) {
      assert.equal(q.body?.branch, 'pr-assets');
      assert.equal(typeof q.body?.content, 'string');
    }
    assert.match(
      r.stdout,
      new RegExp(`!\\[before\\.png\\]\\(https://github\\.com/${OWNER_REPO}/blob/pr-assets/pr-12/before\\.png\\?raw=true\\)`),
    );
    assert.match(r.stdout, /flow\.gif\?raw=true/);
  } finally {
    await gh.close();
  }
});

// ---- pr-policy CI entry ----

const HEAD_SHA = 'a'.repeat(40);

async function runPolicy(pr: Json, files: Json[], reviews: Json[]) {
  const gh = await fakeGitHub((q) => {
    if (q.path === `/repos/${OWNER_REPO}/pulls/5`) return { body: pr };
    if (q.path === `/repos/${OWNER_REPO}/pulls/5/files`) return { body: files };
    if (q.path === `/repos/${OWNER_REPO}/pulls/5/reviews`) return { body: reviews };
    if (q.method === 'POST' && q.path === `/repos/${OWNER_REPO}/statuses/${HEAD_SHA}`) return { status: 201, body: {} };
    return undefined;
  });
  const dir = await repoWithBranch({});
  const event = join(dir, '.git', 'event.json');
  const summary = join(dir, '.git', 'summary.md');
  await writeFile(
    event,
    json({ pull_request: { number: 5, title: 'stale title', body: '', labels: [] }, repository: { full_name: OWNER_REPO } }),
  );
  const r = await cli(['pr-policy'], {
    cwd: dir,
    env: { AGENTKIT_GITHUB_API: gh.api, GITHUB_TOKEN: 'ci-token', GITHUB_EVENT_PATH: event, GITHUB_STEP_SUMMARY: summary },
  });
  await gh.close();
  const statuses = gh.requests.filter((q) => q.method === 'POST' && q.path.includes('/statuses/')).map((q) => q.body as Json);
  return { r, summary: await readFile(summary, 'utf8').catch(() => ''), gh, statuses };
}

test('pr-policy reads the live PR from the API and fails a bad PR with a job summary', async () => {
  const { r, summary, gh, statuses } = await runPolicy(
    { number: 5, title: 'Changed stuff', body: '## Summary\n\nx\n', labels: [], user: { login: BOT }, head: { sha: HEAD_SHA } },
    [{ filename: '.github/workflows/ci.yml', additions: 2, deletions: 0 }],
    [],
  );
  assert.equal(r.status, 0, r.stderr);
  assert.equal(statuses.at(-1)?.state, 'failure');
  assert.ok(gh.requests.every((q) => q.auth === 'Bearer ci-token' || q.auth === 'token ci-token'));
  for (const re of [/title/i, /approv/i, /review record/i, /high/i]) assert.match(summary, re);
});

test('pr-policy passes a good low-risk PR', async () => {
  const { r, summary, statuses } = await runPolicy(
    {
      number: 5,
      title: 'feat(app): change things',
      body: BODY,
      labels: [{ name: 'risk:low' }],
      user: { login: BOT },
      head: { sha: HEAD_SHA },
    },
    [{ filename: 'src/app.ts', additions: 3, deletions: 1 }],
    [],
  );
  assert.equal(r.status, 0, r.stderr + summary);
  assert.equal(statuses.at(-1)?.state, 'success');
  assert.match(summary, /low/i);
});

// ---- github setup ----

function setupGitHub() {
  const state = {
    rulesets: [] as Json[],
    repo: {
      allow_squash_merge: true,
      allow_merge_commit: true,
      allow_rebase_merge: true,
      allow_auto_merge: false,
      delete_branch_on_merge: false,
    } as Json,
    labels: [{ name: 'bug' }] as Json[],
    branches: new Set(['main']),
  };
  const handler: Handler = (q) => {
    const base = `/repos/${OWNER_REPO}`;
    if (q.method === 'GET' && q.path === `${base}/rulesets`) return { body: state.rulesets.map((r) => ({ id: r.id, name: r.name })) };
    if (q.method === 'GET' && q.path.startsWith(`${base}/rulesets/`))
      return { body: state.rulesets.find((r) => `${base}/rulesets/${r.id}` === q.path) };
    if (q.method === 'POST' && q.path === `${base}/rulesets`) {
      state.rulesets.push({ ...q.body, id: 1 });
      return { status: 201, body: { id: 1 } };
    }
    if (q.method === 'PUT' && q.path === `${base}/rulesets/1`) {
      state.rulesets[0] = { ...q.body, id: 1 };
      return { body: { id: 1 } };
    }
    if (q.method === 'GET' && q.path === base) return { body: state.repo };
    if (q.method === 'PATCH' && q.path === base) {
      Object.assign(state.repo, q.body);
      return { body: state.repo };
    }
    if (q.method === 'GET' && q.path === `${base}/labels`) return { body: state.labels };
    if (q.method === 'POST' && q.path === `${base}/labels`) {
      state.labels.push({ name: q.body?.name });
      return { status: 201, body: {} };
    }
    if (q.method === 'GET' && q.path.startsWith(`${base}/branches/`)) {
      return state.branches.has(q.path.slice(`${base}/branches/`.length))
        ? { body: { name: 'x' } }
        : { status: 404, body: { message: 'Branch not found' } };
    }
    if (q.method === 'POST' && q.path === `${base}/git/trees`) return { status: 201, body: { sha: 'tree1' } };
    if (q.method === 'POST' && q.path === `${base}/git/commits`) return { status: 201, body: { sha: 'commit1' } };
    if (q.method === 'POST' && q.path === `${base}/git/refs`) {
      state.branches.add(String(q.body?.ref).replace('refs/heads/', ''));
      return { status: 201, body: {} };
    }
    return undefined;
  };
  return { state, handler };
}

test('github setup applies the ruleset, merge settings, labels and pr-assets branch; a rerun changes nothing', async () => {
  const { state, handler } = setupGitHub();
  const gh = await fakeGitHub(handler);
  const dir = await repoWithBranch({});
  const env = { AGENTKIT_GITHUB_API: gh.api, GH_TOKEN: 'user-token', AGENTKIT_GITHUB_REPO: OWNER_REPO };
  try {
    const dry = await cli(['github', 'setup', '--dry-run'], { cwd: dir, env });
    assert.equal(dry.status, 0, dry.stderr);
    assert.equal(gh.writes().length, 0, 'dry run writes nothing');
    assert.match(dry.stdout, /ruleset/i);

    const first = await cli(['github', 'setup'], { cwd: dir, env });
    assert.equal(first.status, 0, first.stderr);
    assert.ok(gh.requests.every((q) => q.auth === 'Bearer user-token' || q.auth === 'token user-token'));
    const rs = state.rulesets[0] as Json & {
      rules: Array<{ type: string; parameters?: Json }>;
      bypass_actors: unknown[];
      conditions: Json;
    };
    assert.equal(rs.name, 'agentkit');
    assert.deepEqual(rs.bypass_actors, []);
    assert.deepEqual((rs.conditions as { ref_name: { include: string[] } }).ref_name.include, ['refs/heads/main']);
    const types = rs.rules.map((r) => r.type).sort();
    assert.deepEqual(types, ['deletion', 'non_fast_forward', 'pull_request', 'required_status_checks']);
    const checks = rs.rules.find((r) => r.type === 'required_status_checks')?.parameters as {
      required_status_checks: Array<{ context: string }>;
    };
    assert.deepEqual(checks.required_status_checks.map((c) => c.context).sort(), ['gate', 'pr-policy']);
    const prRule = rs.rules.find((r) => r.type === 'pull_request')?.parameters as Json;
    assert.deepEqual([prRule.required_approving_review_count, prRule.dismiss_stale_reviews_on_push], [0, true]);
    assert.deepEqual(
      [
        state.repo.allow_squash_merge,
        state.repo.allow_merge_commit,
        state.repo.allow_rebase_merge,
        state.repo.allow_auto_merge,
        state.repo.delete_branch_on_merge,
      ],
      [true, false, false, true, true],
    );
    assert.deepEqual(state.labels.map((l) => l.name).sort(), ['bug', 'risk:high', 'risk:low']);
    assert.ok(state.branches.has('pr-assets'));
    const commit = gh.requests.find((q) => q.path === `/repos/${OWNER_REPO}/git/commits`);
    assert.deepEqual(commit?.body?.parents, [], 'pr-assets is an orphan branch');

    const before = gh.writes().length;
    const again = await cli(['github', 'setup'], { cwd: dir, env });
    assert.equal(again.status, 0, again.stderr);
    assert.equal(gh.writes().length, before, 'second run sends no writes');
  } finally {
    await gh.close();
  }
});

// ---- kit rendering ----

test('sync renders the PR template, workflows, pr-policy job, deny rules and the pr.json stub', async () => {
  const dir = await tmpProject();
  await core.init(dir);
  const template = await read(dir, '.github/pull_request_template.md');
  for (const s of ['Summary', 'Risk', 'Brief and design', 'Tests and gates', 'Visuals', 'Review'])
    assert.match(template, new RegExp(`^## ${s}$`, 'm'));
  assert.match(template, /agentkit-review/);
  for (const w of ['ship', 'review']) {
    assert.ok(await exists(dir, `.agentkit/workflows/${w}.md`), w);
    assert.ok(await exists(dir, `.claude/skills/${w}/SKILL.md`), w);
  }
  assert.match(await read(dir, '.agentkit/workflows/execute.md'), /ship/);
  const ci = await read(dir, '.github/workflows/agentkit-policy.yml');
  assert.match(ci, /pull_request_review/);
  assert.match(ci, /pr-policy/);
  assert.match(ci, /bin\/agentkit\.js/);
  const settings = JSON.parse(await read(dir, '.claude/settings.json'));
  for (const rule of ['Bash(gh pr merge:*)', 'Bash(gh pr review:*)', 'Bash(git push origin main:*)', 'Bash(git push origin HEAD:main:*)']) {
    assert.ok(settings.permissions.deny.includes(rule), rule);
  }
  const pr = JSON.parse(await read(dir, '.agentkit/pr.json'));
  assert.equal(pr.risk.maxLowLines, 400);
  assert.equal(pr.risk.maxLowFiles, 25);
  assert.ok(pr.risk.high.includes('.github/**'));
  assert.ok(Array.isArray(pr.ui));
});

test('sync puts the bot git identity into Claude settings when pr.json names a bot', async () => {
  const dir = await tmpProject();
  await put(dir, '.agentkit/pr.json', json({ ...CONFIG, bot: { slug: SLUG, userId: 9001 } }));
  await core.init(dir);
  const env = JSON.parse(await read(dir, '.claude/settings.json')).env as Json;
  assert.deepEqual(
    [env.GIT_AUTHOR_NAME, env.GIT_AUTHOR_EMAIL, env.GIT_COMMITTER_NAME, env.GIT_COMMITTER_EMAIL],
    [BOT, `9001+${BOT}@users.noreply.github.com`, BOT, `9001+${BOT}@users.noreply.github.com`],
  );
});

test('the CI pin is the merge base with origin/main, not HEAD', async () => {
  // A kit inside its own git repository, like an agentkit checkout on a feature branch.
  const kitRepo = await tmp('kitrepo');
  const kit = await tmpKit();
  execFileSync('cp', ['-R', kit, join(kitRepo, 'kit')]);
  await put(kitRepo, 'package.json', json({ name: 'agentkit', version: '0.1.0' }));
  execFileSync('git', ['init', '-q', kitRepo]);
  git(kitRepo, 'add', '-A');
  git(kitRepo, 'commit', '-qm', 'chore: kit');
  git(kitRepo, 'branch', '-M', 'main');
  const onMain = git(kitRepo, 'rev-parse', 'HEAD');
  const origin = await mkdtemp(join(tmpdir(), 'agentkit-pr-kitorigin-'));
  execFileSync('git', ['init', '-q', '--bare', origin]);
  git(kitRepo, 'remote', 'add', 'origin', origin);
  git(kitRepo, 'push', '-q', 'origin', 'main');
  git(kitRepo, 'checkout', '-qb', 'feat/x');
  await put(kitRepo, 'kit/core/extra.txt', 'x\n');
  git(kitRepo, 'add', '-A');
  git(kitRepo, 'commit', '-qm', 'feat: unmerged');

  const dir = await tmpProject();
  await core.init(dir, { kitDir: join(kitRepo, 'kit') });
  const ci = await read(dir, '.github/workflows/agentkit.yml');
  assert.match(ci, new RegExp(`agentkit#${onMain}`));
});
