// `agentkit tour`: one self-contained HTML page that shows someone new how a project works, why, and how to
// ship changes to it. Stories first, grounded in code and the project's own records; reference and harness after.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import * as core from '../../src/core/index.ts';
import { PKG_ROOT } from '../../src/paths.ts';
import { exists, tmpProject } from '../core/helpers.ts';

type Json = Record<string, unknown>;
// biome-ignore lint/suspicious/noExplicitAny: fields added by this change
type Any = any;
// biome-ignore lint/suspicious/noExplicitAny: module surface added by this change
const arch = (): Promise<any> => import('../../src/arch/index.ts');

const OWNER_REPO = 'acme/shop';
const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;

async function put(dir: string, rel: string, content: string): Promise<void> {
  await mkdir(dirname(join(dir, rel)), { recursive: true });
  await writeFile(join(dir, rel), content);
}

function git(dir: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
    { encoding: 'utf8' },
  ).trim();
}

function cli(args: string[], cwd: string, env: NodeJS.ProcessEnv = {}): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    // No GitHub unless a test provides one: an unset repo means the PR sections are skipped, never fetched.
    const base = { ...process.env, AGENTKIT_GITHUB_REPO: '', GH_TOKEN: '', GITHUB_TOKEN: '' };
    // A command that starts a server would hang the test; kill it after 10s (status null, never 0 or 1).
    const child = spawn(process.execPath, [join(PKG_ROOT, 'src/cli.ts'), ...args], { cwd, env: { ...base, ...env }, timeout: 10_000 });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

// The page embeds its data as JSON in <script type="application/json" id="tour-data">.
function tourData(html: string): Any {
  const m = /<script type="application\/json" id="tour-data">([\s\S]*?)<\/script>/.exec(html);
  assert.ok(m, 'tour-data script missing');
  return JSON.parse(m[1]);
}

const MAP: Json = {
  version: 1,
  name: 'shop',
  summary: 'Online shop with a payment provider.',
  groups: [{ id: 'backend', name: 'Backend', summary: 'Server side.' }],
  parts: [
    { id: 'buyer', name: 'Buyer', kind: 'human', summary: 'Places orders.' },
    {
      id: 'api',
      name: 'API',
      kind: 'service',
      summary: 'Orders and payments.',
      group: 'backend',
      paths: ['src/api/**'],
      entry: [{ path: 'src/api/main.ts' }],
      tests: ['test/api/**'],
      evidence: [{ path: 'src/api/main.ts', lines: [1, 3] }],
    },
    { id: 'db', name: 'Database', kind: 'store', summary: 'Orders.', group: 'backend', paths: ['db/**'] },
    { id: 'psp', name: 'Payment provider', kind: 'external', summary: 'Charges cards.' },
  ],
  links: [
    { id: 'buyer-api', from: 'buyer', to: 'api', kind: 'calls', summary: 'HTTPS.' },
    { id: 'api-db', from: 'api', to: 'db', kind: 'writes', summary: 'Stores orders.', evidence: [{ path: 'src/api/main.ts' }] },
    { id: 'api-psp', from: 'api', to: 'psp', kind: 'calls', summary: 'Charges after commit.' },
  ],
  flows: [
    {
      id: 'order',
      name: 'Place an order',
      steps: [
        { ref: 'buyer-api', note: 'Buyer submits.' },
        { ref: 'api-db', note: 'Order stored.' },
      ],
    },
  ],
  decisions: [
    {
      id: 'charge-after-commit',
      title: 'Charge the card after the order commits',
      refs: ['api', 'api-psp'],
      chose: 'Authorize before the transaction, capture after commit.',
      alternatives: [{ option: 'Charge inside the transaction', whyNot: 'A slow provider holds row locks.' }],
      tradeoffs: ['A crash between commit and capture needs a reconcile job.'],
      evidence: [{ path: 'src/api/main.ts', lines: [2, 2] }],
      sources: [
        { title: 'Transactional outbox', url: 'https://example.com/outbox', accessed: '2026-11-20', claim: 'Side effects after commit.' },
      ],
    },
  ],
  stories: [
    {
      id: 'payments',
      title: 'Payments without holding locks',
      hook: 'Charging a card inside the order transaction held row locks for seconds.',
      arc: {
        context: 'Orders and payments share one request.',
        tension: 'The provider is slow and can fail after charging.',
        options: 'Charge inside the transaction, or authorize first and capture after commit.',
        decision: 'Authorize first, capture after commit.',
        debate: 'Review asked what happens on a crash between commit and capture.',
        outcome: 'A reconcile job closes the gap; a test kills the process between the two.',
        open: 'Refunds are still synchronous.',
      },
      beats: [
        { text: 'An order arrives at the API.', highlight: ['buyer', 'buyer-api'], refs: [{ evidence: { path: 'src/api/main.ts' } }] },
        { text: 'The card is captured only after commit.', highlight: ['api-psp'], refs: [{ decision: 'charge-after-commit' }] },
      ],
    },
  ],
  sources: { hardProblems: 'docs/hard-problems.md' },
};

async function project(map: Json = MAP): Promise<string> {
  const dir = await tmpProject('shop');
  await core.init(dir);
  await put(dir, 'src/api/main.ts', 'export function order() {\n  return capture();\n}\n');
  await put(dir, 'db/schema.sql', 'create table orders ();\n');
  await put(dir, 'test/api/order.test.ts', '// test\n');
  await put(dir, '.agentkit/architecture.json', json(map));
  await put(dir, '.agentkit/pr.json', json({ risk: { high: ['db/**'], maxLowLines: 400, maxLowFiles: 25 }, ui: [] }));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'chore: initial');
  return dir;
}

async function tour(dir: string, args: string[] = [], env: NodeJS.ProcessEnv = {}): Promise<{ html: string; data: Any; stdout: string }> {
  const r = await cli(['tour', ...args], dir, env);
  assert.equal(r.status, 0, r.stderr);
  const html = await readFile(join(dir, '.agentkit/tour.html'), 'utf8');
  return { html, data: tourData(html), stdout: r.stdout };
}

// ---- map validation ----

test('validate: decisions need evidence, sources need url and access date, beats need refs, stories need every arc field', async () => {
  const { validate } = await arch();
  const errors = (patch: (m: Any) => void): string[] => {
    const m = structuredClone(MAP) as Any;
    patch(m);
    return validate(m).errors as string[];
  };
  assert.deepEqual(
    errors(() => {}),
    [],
  );
  assert.ok(errors((m) => (m.decisions[0].evidence = [])).some((e) => /decisions\[0\].*evidence/.test(e)));
  assert.ok(errors((m) => delete m.decisions[0].sources[0].url).some((e) => /sources\[0\].*url/.test(e)));
  assert.ok(errors((m) => delete m.decisions[0].sources[0].accessed).some((e) => /sources\[0\].*accessed/.test(e)));
  assert.ok(errors((m) => (m.stories[0].beats[1].refs = [])).some((e) => /stories\[0\].*beats\[1\].*refs/.test(e)));
  assert.ok(errors((m) => delete m.stories[0].arc.debate).some((e) => /stories\[0\].*arc.*debate/.test(e)));
  assert.ok(errors((m) => (m.stories[0].beats[0].highlight = ['nope'])).some((e) => /nope/.test(e)));
  assert.ok(errors((m) => (m.parts[1].group = 'nope')).some((e) => /group/.test(e)));
});

test('validate: a map without any of the new fields is still valid', async () => {
  const { validate } = await arch();
  const { groups, decisions, stories, sources, ...old } = MAP as Any;
  old.parts = old.parts.map(({ group, entry, tests, evidence, ...p }: Any) => p);
  old.links = old.links.map(({ evidence, ...l }: Any) => l);
  assert.deepEqual(validate(old).errors, []);
});

test('agentkit status reports evidence paths that no longer exist', async () => {
  const map = structuredClone(MAP) as Any;
  map.decisions[0].evidence.push({ path: 'src/api/gone.ts' });
  const dir = await project(map);
  const r = await cli(['status', '--json'], dir);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).architecture.missingEvidence, ['src/api/gone.ts']);
});

// ---- the page ----

test('tour writes one self-contained file with the diagrams laid out', async () => {
  const dir = await project();
  const { html, stdout } = await tour(dir);
  assert.match(stdout, /\.agentkit\/tour\.html/);
  assert.doesNotMatch(html, /<script[^>]+src=/i, 'no external scripts');
  assert.doesNotMatch(html, /<link[^>]+href=/i, 'no external stylesheets');
  assert.doesNotMatch(html, /src="https?:|url\(\s*['"]?https?:|@import/i, 'no network loads');
  for (const id of ['api', 'db', 'psp', 'buyer']) {
    assert.match(html, new RegExp(`<g[^>]*data-part="${id}"[^>]*>[\\s\\S]*?<rect[^>]*x="[\\d.]+"[^>]*y="[\\d.]+"`), `part ${id} laid out`);
  }
  assert.match(html, /<g[^>]*data-group="backend"/, 'groups drawn');
  assert.match(html, /<path[^>]*data-link="api-db"[^>]*d="M[\d.]/, 'links routed');
  assert.ok(await exists(dir, '.agentkit/tour.html'));
  assert.match(await readFile(join(dir, '.agentkit/.gitignore'), 'utf8'), /tour\.html/, 'the page is not committed');
});

test('--out writes somewhere else', async () => {
  const dir = await project();
  const r = await cli(['tour', '--out', 'docs/design.html'], dir);
  assert.equal(r.status, 0, r.stderr);
  tourData(await readFile(join(dir, 'docs/design.html'), 'utf8'));
});

test('stories come first and step through beats that highlight parts and links', async () => {
  const dir = await project();
  const { html, data } = await tour(dir);
  assert.equal(data.stories[0].id, 'payments');
  assert.ok(html.indexOf('id="stories"') < html.indexOf('id="reference"'), 'stories before reference');
  assert.ok(html.indexOf('id="reference"') < html.indexOf('id="shipping"'), 'reference before shipping');
  const beats = [...html.matchAll(/data-beat="(\d+)"[^>]*data-highlight="([^"]*)"/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(beats, [
    ['0', 'buyer buyer-api'],
    ['1', 'api-psp'],
  ]);
  for (const field of ['context', 'tension', 'options', 'decision', 'debate', 'outcome', 'open']) {
    assert.ok(data.stories[0].arc[field], field);
  }
});

test('each part carries its evidence, entry files, tests and the risk of changing it', async () => {
  const dir = await project();
  const { data } = await tour(dir);
  const part = (id: string) => data.parts.find((p: Any) => p.id === id);
  assert.deepEqual(part('api').evidence[0].path, 'src/api/main.ts');
  assert.deepEqual(part('api').entry[0].path, 'src/api/main.ts');
  assert.deepEqual(part('api').testFiles, ['test/api/order.test.ts']);
  assert.equal(part('api').risk, 'low');
  assert.equal(part('db').risk, 'high', 'db/** is high risk in pr.json');
  assert.deepEqual(data.decisions[0].refs.includes('api') && data.decisions[0].sources[0].url, 'https://example.com/outbox');
});

test('the shipping section comes from the harness: verbs, workflow, tiers, protected paths', async () => {
  const dir = await project();
  const { data } = await tour(dir);
  const h = data.harness;
  for (const v of ['check', 'contract', 'audit'])
    assert.ok(
      h.verbs.some((x: Any) => x.name === v),
      v,
    );
  assert.deepEqual(
    h.workflow.map((s: Any) => s.name),
    ['brief', 'architecture', 'acceptance', 'execute', 'ship'],
  );
  assert.ok(h.protected.includes('verbs/**'));
  assert.ok(h.implementers.some((x: Any) => x.name === 'implementer-deep'));
});

test('a small map with no stories, decisions or problems opens on the picture and has no empty sections', async () => {
  const small: Json = {
    version: 1,
    name: 'tiny',
    summary: 'A script.',
    parts: [
      { id: 'user', name: 'User', kind: 'human', summary: 'Runs it.' },
      { id: 'cli', name: 'CLI', kind: 'app', summary: 'Does the thing.', paths: ['src/**'] },
      { id: 'disk', name: 'Disk', kind: 'store', summary: 'Files.' },
    ],
    links: [
      { id: 'user-cli', from: 'user', to: 'cli', kind: 'calls', summary: 'Shell.' },
      { id: 'cli-disk', from: 'cli', to: 'disk', kind: 'writes', summary: 'Output.' },
    ],
    flows: [],
  };
  const dir = await project(small);
  const { html } = await tour(dir);
  for (const id of ['stories', 'decisions', 'hard-problems', 'debates', 'flows']) {
    assert.doesNotMatch(html, new RegExp(`id="${id}"`), `${id} section should be absent`);
  }
  assert.match(html, /id="system"/);
});

// ---- records: hard problems and merged PRs ----

const HARD = `# Hard problems

## 1. Payments without holding locks

Status: solved (#7)

- Problem: charging inside the order transaction held locks while the provider responded.
- Approach: authorize first, capture after commit.
- Solution: a test kills the process between commit and capture; the reconcile job finishes it.
- Tradeoff: refunds stay synchronous.

## 2. Reporting at scale

Status: open

- Problem: reports scan every order.
- Approach: none yet.
`;

const REVIEW = {
  version: 1,
  base: 'a',
  head: 'b',
  findings: [
    {
      id: 'f1',
      severity: 'blocking',
      file: 'src/api/main.ts',
      line: 2,
      claim: 'A crash between commit and capture loses the charge.',
      evidence: 'kill -9 test',
      resolution: { kind: 'fixed', commit: 'c1' },
      recheck: 'resolved',
    },
    {
      id: 'f2',
      severity: 'minor',
      file: 'db/schema.sql',
      claim: 'Index on orders.created_at.',
      evidence: 'explain',
      resolution: { kind: 'dismissed', reason: 'Table is small.' },
    },
  ],
};

async function fakeGitHub() {
  const pulls = [
    {
      number: 7,
      title: 'feat(api): capture payments after commit',
      body: `## Summary\n\nCapture after commit.\n\nTradeoffs:\n- Refunds stay synchronous.\n\n## Review\n\n<!-- agentkit-review ${JSON.stringify(REVIEW)} -->\n`,
      merged_at: '2026-11-20T10:00:00Z',
      html_url: `https://github.com/${OWNER_REPO}/pull/7`,
      user: { login: 'acme-agent[bot]' },
    },
    { number: 8, title: 'chore: closed without merge', body: '', merged_at: null, html_url: '', user: { login: 'x' } },
  ];
  const files: Record<string, unknown[]> = {
    '7': [
      { filename: 'src/api/main.ts', additions: 3, deletions: 1 },
      { filename: 'db/schema.sql', additions: 1, deletions: 0 },
    ],
  };
  const server = createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0];
    res.writeHead(200, { 'content-type': 'application/json' });
    if (path === `/repos/${OWNER_REPO}/pulls`) return res.end(JSON.stringify(pulls));
    const m = new RegExp(`^/repos/${OWNER_REPO}/pulls/(\\d+)/files$`).exec(path);
    if (m) return res.end(JSON.stringify(files[m[1]] ?? []));
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    env: {
      AGENTKIT_GITHUB_API: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      AGENTKIT_GITHUB_REPO: OWNER_REPO,
      GH_TOKEN: 't',
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

test('hard problems are parsed from the project file and linked to the parts their PRs changed', async () => {
  const dir = await project();
  await put(dir, 'docs/hard-problems.md', HARD);
  const gh = await fakeGitHub();
  try {
    const { data, html } = await tour(dir, [], gh.env);
    const [p1, p2] = data.hardProblems;
    assert.deepEqual([p1.number, p1.title, p1.status, p1.prs], [1, 'Payments without holding locks', 'solved', [7]]);
    assert.match(p1.problem, /held locks/);
    assert.match(p1.tradeoff, /refunds/i);
    assert.deepEqual(p1.parts.sort(), ['api', 'db']);
    assert.equal(p2.status, 'open');
    assert.match(html, /id="hard-problems"/);
  } finally {
    await gh.close();
  }
});

test('merged PRs link to parts by changed files; review findings become debates with their outcome', async () => {
  const dir = await project();
  const gh = await fakeGitHub();
  try {
    const { data, html } = await tour(dir, [], gh.env);
    assert.deepEqual(
      data.prs.map((p: Any) => p.number),
      [7],
      'unmerged PRs are left out',
    );
    assert.deepEqual(data.prs[0].parts.sort(), ['api', 'db']);
    assert.deepEqual(data.prs[0].tradeoffs, ['Refunds stay synchronous.']);
    const debates = data.debates.map((d: Any) => [d.pr, d.severity, d.outcome, d.parts.join(',')]);
    assert.deepEqual(debates, [
      [7, 'blocking', 'fixed in c1, recheck resolved', 'api'],
      [7, 'minor', 'dismissed: Table is small.', 'db'],
    ]);
    assert.match(html, /id="debates"/);
  } finally {
    await gh.close();
  }
});

test('without GitHub the page is still written and says the PR sections are missing', async () => {
  const dir = await project();
  const { data, html } = await tour(dir, [], {
    AGENTKIT_GITHUB_API: 'http://127.0.0.1:9',
    AGENTKIT_GITHUB_REPO: OWNER_REPO,
    GH_TOKEN: 't',
  });
  assert.equal(data.prs, null);
  assert.match(html, /pull requests (were )?not available/i);
});

// ---- proposals ----

test('--proposed renders the proposed map and marks what changed', async () => {
  const dir = await project();
  const proposed = structuredClone(MAP) as Any;
  proposed.parts.push({ id: 'queue', name: 'Queue', kind: 'queue', summary: 'Async work.', group: 'backend' });
  proposed.parts = proposed.parts.filter((p: Any) => p.id !== 'psp');
  proposed.links = proposed.links.filter((l: Any) => l.to !== 'psp');
  proposed.decisions[0].refs = ['api'];
  proposed.stories = [];
  await put(dir, '.agentkit/architecture.proposed.json', json(proposed));
  const { html, data } = await tour(dir, ['--proposed']);
  assert.ok(data.diff.parts.added.includes('queue'));
  assert.ok(data.diff.parts.removed.includes('psp'));
  assert.match(html, /data-part="queue"[^>]*data-change="added"/);
  assert.match(html, /data-part="psp"[^>]*data-change="removed"/);
});

// ---- the UI server is gone ----

test('the UI server is removed: no command, no server code, no frontend, no mentions in the kit', async () => {
  const dir = await tmpProject();
  const r = await cli(['ui'], dir);
  assert.equal(r.status, 1, 'unknown command prints usage and exits 1');
  assert.equal(await exists(PKG_ROOT, 'src/ui'), false);
  assert.equal(await exists(PKG_ROOT, 'ui'), false);
  const kitFiles = async (d: string): Promise<string[]> =>
    (await readdir(d, { withFileTypes: true, recursive: true })).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
  for (const f of await kitFiles(join(PKG_ROOT, 'kit'))) {
    assert.doesNotMatch(await readFile(f, 'utf8'), /agentkit ui\b|agentkit UI\b/, f);
  }
});

test('the map and architecture workflows use the tour for review and include the story and citation passes', async () => {
  const dir = await tmpProject();
  await core.init(dir);
  const map = await readFile(join(dir, '.agentkit/workflows/map.md'), 'utf8');
  assert.match(map, /agentkit tour --proposed/);
  assert.match(map, /stor(y|ies)/i);
  assert.match(map, /citation|sources?.*check|check.*sources?/i);
  assert.match(map, /fresh/i);
  const architecture = await readFile(join(dir, '.agentkit/workflows/architecture.md'), 'utf8');
  assert.match(architecture, /agentkit tour --proposed/);
});
