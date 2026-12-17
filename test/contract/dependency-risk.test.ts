// Dependency-only PRs: when every changed manifest differs from the merge base only in its dependency tables, and
// every new or changed spec there is a registry spec, the manifests and root lockfiles are not high-risk paths and
// root lockfile lines do not count toward maxLowLines. The audit in the required `gate` check judges the
// dependencies themselves. Files that can redirect the registry, and nested lockfiles, are always high risk.
// GitHub is a fake server in this process; it serves file contents per commit from a small model.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { DEFAULT_CONFIG } from '../../src/github/policy.ts';
import { PKG_ROOT } from '../../src/paths.ts';
import { tmpProject } from '../core/helpers.ts';

type Json = Record<string, unknown>;
// biome-ignore lint/suspicious/noExplicitAny: module surface added by this change
const policy = (): Promise<any> => import('../../src/github/policy.ts');

const OWNER_REPO = 'acme/shop';
const SLUG = 'acme-agent';
const BOT = `${SLUG}[bot]`;
const TOKEN = 'ghs_installation_token_123';
const BASE_TIP = 'a'.repeat(40);
const MERGE_BASE = 'b'.repeat(40);
const HEAD_SHA = 'c'.repeat(40);
const EXEMPT = 'dependency-only change; the audit in gate judges it';

const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;

const BODY = `## Summary

Bumps a dependency.

## Risk

Low: dependencies only.

## Brief and design

Trivial: dependency bump.

## Tests and gates

- verbs/check: check: ok

## Visuals

n/a

## Review

No blocking findings.
<!-- agentkit-review {"version":1,"base":"aaa","head":"bbb","findings":[]} -->
`;

// The default risk rules: root manifests and lockfiles only. Nested manifests are high risk by code, not config.
const config = (over: Json = {}): Json => ({ bot: { slug: SLUG }, risk: DEFAULT_CONFIG.risk, ui: [], ...over });

const PKG = {
  name: 'shop',
  version: '1.0.0',
  scripts: { test: 'node --test' },
  dependencies: { leftpad: '^1.0.0', express: '^4.18.0' },
  devDependencies: { typescript: '^5.0.0' },
};
const pkg = (over: Json = {}) => json({ ...PKG, ...over });
const BUMP = pkg({ dependencies: { leftpad: '^1.1.0', express: '^4.18.0' } });

const CARGO = `[package]
name = "shop"
version = "0.1.0"
edition = "2021"

[dependencies]
serde = "1.0.100"
tokio = { version = "1.30", features = ["rt"] }

[target.'cfg(unix)'.dependencies]
libc = "0.2.100"
`;

// ---- pure: evaluate and riskTier take the result as an optional input ----

function input(over: Json = {}): Json {
  return {
    title: 'build(deps): bump leftpad',
    body: BODY,
    labels: [],
    files: [
      { path: 'package.json', additions: 1, deletions: 1, status: 'modified' },
      { path: 'package-lock.json', additions: 900, deletions: 300, status: 'modified' },
    ],
    reviews: [],
    botLogin: BOT,
    author: BOT,
    config: config(),
    ...over,
  };
}

test('deps: without a dependency result, manifest and lockfile paths are high risk as before', async () => {
  const { evaluate } = await policy();
  const r = evaluate(input());
  assert.equal(r.tier, 'high');
  assert.ok(
    r.reasons.some((x: string) => /high-risk paths: package\.json, package-lock\.json/.test(x)),
    r.reasons.join('; '),
  );
  assert.ok(
    r.reasons.some((x: string) => /changed lines/.test(x)),
    r.reasons.join('; '),
  );
});

test('deps: an exempt result makes the paths and root lockfile lines low risk, with the reason shown', async () => {
  const { evaluate } = await policy();
  const r = evaluate(input({ deps: { exempt: ['package.json', 'package-lock.json'], reason: EXEMPT } }));
  assert.deepEqual([r.tier, r.merge, r.ok], ['low', 'auto', true], `${r.reasons.join('; ')} | ${r.failures.join('; ')}`);
  assert.ok(r.reasons.includes(EXEMPT), r.reasons.join('; '));
});

test('deps: manifest lines still count toward maxLowLines', async () => {
  const { evaluate } = await policy();
  const files = [
    { path: 'package.json', additions: 401, deletions: 0, status: 'modified' },
    { path: 'package-lock.json', additions: 900, deletions: 300, status: 'modified' },
  ];
  const r = evaluate(input({ files, deps: { exempt: ['package.json', 'package-lock.json'], reason: EXEMPT } }));
  assert.equal(r.tier, 'high');
  assert.ok(
    r.reasons.some((x: string) => /401 changed lines/.test(x)),
    r.reasons.join('; '),
  );
});

test('deps: yolo.keep and the self-hosted protected paths are never exempt', async () => {
  const { evaluate, SELF_HOSTED_PROTECTED } = await policy();
  const deps = { exempt: ['package.json', 'package-lock.json'], reason: EXEMPT };
  const kept = evaluate(input({ deps, config: config({ yolo: { keep: ['package-lock.json'] } }) }));
  assert.equal(kept.tier, 'high');
  assert.ok(
    kept.reasons.some((x: string) => /high-risk paths: package-lock\.json/.test(x)),
    kept.reasons.join('; '),
  );
  const self = evaluate(input({ deps, config: config({ yolo: { keep: SELF_HOSTED_PROTECTED } }) }));
  assert.equal(self.tier, 'high');
  assert.ok(
    self.reasons.some((x: string) => /high-risk paths: package\.json, package-lock\.json/.test(x)),
    self.reasons.join('; '),
  );
});

test('deps: registry redirects, the allowlist and nested lockfiles are high risk whatever pr.json says', async () => {
  const { evaluate, ALWAYS_HIGH } = await policy();
  const empty = config({ risk: { high: [], maxLowLines: 400, maxLowFiles: 25 } });
  const always = [
    '.agentkit/deps.json',
    '.npmrc',
    'web/.npmrc',
    '.cargo/config.toml',
    'crates/a/.cargo/config.toml',
    'npm-shrinkwrap.json',
    'web/npm-shrinkwrap.json',
    'web/package-lock.json',
    'crates/a/Cargo.lock',
  ];
  for (const path of always) {
    const r = evaluate(input({ config: empty, files: [{ path, additions: 1, deletions: 0, status: 'modified' }] }));
    assert.equal(r.tier, 'high', `${path}: ${r.reasons.join('; ')}`);
    assert.equal(r.merge, 'human', `${path} must wait for a person even in yolo mode`);
  }
  for (const path of ['package-lock.json', 'Cargo.lock', 'src/npmrc.ts']) {
    const r = evaluate(input({ config: empty, files: [{ path, additions: 1, deletions: 0, status: 'modified' }] }));
    assert.equal(r.tier, 'low', `${path}: ${r.reasons.join('; ')}`);
  }
  const nested = evaluate(
    input({
      files: [{ path: 'web/package-lock.json', additions: 1, deletions: 0, status: 'modified' }],
      deps: { exempt: ['web/package-lock.json'], reason: EXEMPT },
    }),
  );
  assert.equal(nested.tier, 'high', 'a nested lockfile is never exempt');
  assert.ok(Array.isArray(ALWAYS_HIGH));
});

test('deps: a file or symlink named like a protected directory is protected like its contents', async () => {
  const { evaluate } = await policy();
  const empty = config({ risk: { high: [], maxLowLines: 400, maxLowFiles: 25 } });
  const now = new Date('2026-12-01T12:00:00Z');
  for (const path of ['.cargo', 'crates/a/.cargo']) {
    const r = evaluate(input({ config: empty, files: [{ path, additions: 1, deletions: 0, status: 'added' }] }));
    assert.equal(r.tier, 'high', `${path}: ${r.reasons.join('; ')}`);
  }
  const dirs = [
    '.claude',
    'verbs',
    '.githooks',
    '.github',
    '.github/workflows',
    '.agentkit',
    '.agentkit/bin',
    '.agentkit/hooks',
    '.config',
    '.config/mise',
  ];
  for (const path of [...dirs, '.cargo']) {
    const files = [{ path, additions: 1, deletions: 0, status: 'added' }];
    const r = evaluate(input({ config: empty, files, labels: ['risk:high'], yoloUntil: '2026-12-05', now }));
    assert.equal(r.merge, 'human', `${path} must wait for a person in yolo mode`);
  }
  const plain = evaluate(
    input({
      config: empty,
      files: [{ path: 'src/verbs', additions: 1, deletions: 0 }],
      labels: ['risk:high'],
      yoloUntil: '2026-12-05',
      now,
    }),
  );
  assert.equal(plain.merge, 'auto', 'a path that only shares a name below the root is not protected');
});

test('deps: a manifest at any depth is high risk whatever risk.high lists, unless exempt', async () => {
  const { evaluate } = await policy();
  const empty = config({ risk: { high: [], maxLowLines: 400, maxLowFiles: 25 } });
  for (const path of ['package.json', 'web/package.json', 'Cargo.toml', 'crates/a/Cargo.toml', 'test/fixtures/app/package.json']) {
    const files = [{ path, additions: 1, deletions: 0, status: 'modified' }];
    const r = evaluate(input({ config: empty, files }));
    assert.equal(r.tier, 'high', `${path}: ${r.reasons.join('; ')}`);
    const ok = evaluate(input({ config: empty, files, deps: { exempt: [path], reason: EXEMPT } }));
    assert.equal(ok.tier, 'low', `${path}: ${ok.reasons.join('; ')}`);
  }
});

test('deps: YOLO_PROTECTED paths are never exempt', async () => {
  const { evaluate } = await policy();
  const files = [{ path: 'verbs/package.json', additions: 1, deletions: 0, status: 'modified' }];
  const r = evaluate(input({ files, deps: { exempt: ['verbs/package.json'], reason: EXEMPT } }));
  assert.equal(r.tier, 'high', r.reasons.join('; '));
  assert.ok(
    r.reasons.some((x: string) => /high-risk paths: verbs\/package\.json/.test(x)),
    r.reasons.join('; '),
  );
});

test('deps: key order outside the dependency tables is part of the comparison', async () => {
  const { manifestProblem } = await import('../../src/github/depchange.ts');
  const exports = (first: string, second: string) => JSON.stringify({ '.': { [first]: `./${first}.js`, [second]: `./${second}.js` } });
  const withExports = (text: string, order: string) => text.replace('"scripts"', `"exports": ${order},\n  "scripts"`);
  const before = withExports(pkg(), exports('import', 'default'));
  assert.equal(manifestProblem('package.json', before, withExports(BUMP, exports('import', 'default'))), null);
  assert.match(String(manifestProblem('package.json', before, withExports(BUMP, exports('default', 'import')))), /exports/);
  const reordered = json({ version: PKG.version, ...JSON.parse(BUMP) });
  assert.match(String(manifestProblem('package.json', pkg(), reordered)), /key order/);
});

test('deps: package manager config files and dependency file names match whatever their case', async () => {
  const { evaluate } = await policy();
  const empty = config({ risk: { high: [], maxLowLines: 400, maxLowFiles: 25 } });
  const high = [
    '.yarnrc.yml',
    'web/.yarnrc.yml',
    '.yarnrc',
    'web/.yarnrc',
    'bunfig.toml',
    'web/bunfig.toml',
    'pnpm-workspace.yaml',
    'web/pnpm-workspace.yaml',
    '.pnpmfile.cjs',
    'web/.pnpmfile.cjs',
    '.NPMRC',
    'web/.Npmrc',
    '.Cargo/config.toml',
    'NPM-SHRINKWRAP.JSON',
    '.AgentKit/Deps.json',
    'WEB/Package-Lock.json',
    'web/cargo.LOCK',
    'PACKAGE-LOCK.JSON',
    'cargo.lock',
    'Package.json',
    'web/CARGO.TOML',
  ];
  for (const path of high) {
    const r = evaluate(input({ config: empty, files: [{ path, additions: 1, deletions: 0, status: 'modified' }] }));
    assert.equal(r.tier, 'high', `${path}: ${r.reasons.join('; ')}`);
  }
});

test('deps: npm registry specs are semver versions, ranges and dist-tags; a tarball name is not', async () => {
  const { manifestProblem } = await import('../../src/github/depchange.ts');
  const spec = (s: string) => manifestProblem('package.json', pkg(), pkg({ dependencies: { leftpad: s, express: '^4.18.0' } }));
  const registry = [
    '1.2.3',
    'v1.2.3',
    '=1.2.3',
    '^0.0.1-rc.1',
    '~1.2',
    '1.x',
    '1.2.X',
    '*',
    '',
    'x',
    '>=1.2.3 <2',
    '>= 1.2',
    '1.x || 2.x',
    '^1 || ^2.0.0-beta.2',
    '1.2.3 - 2.3.4',
    '1.0.0+build.5',
    'latest',
    'next-beta',
    'Canary',
  ];
  for (const s of registry) assert.equal(spec(s), null, s);
  const local = ['evil.tgz', 'evil-1.0.0.tar.gz', 'evil.tar', 'EVIL.TGZ', 'Evil-1.0.0.TAR.GZ', 'evil.TAR', 'evil.tar.gz', '1.2.3.tgz'];
  const other = [
    '../evil',
    '.evil',
    'x/evil',
    'git+ssh://x',
    'npm:evil@1',
    'file:evil',
    'link:evil',
    '1.2.3.4',
    'latest!',
    '-beta',
    '1tag',
  ];
  for (const s of [...local, ...other]) assert.match(String(spec(s)), /leftpad is not a registry spec/, s);
});

// ---- pr-policy against a fake GitHub ----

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
  body: Json | null;
}

async function fakeGitHub(route: (r: Req) => [number, unknown] | undefined) {
  const requests: Req[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const r: Req = {
        method: req.method ?? 'GET',
        path: decodeURIComponent((req.url ?? '').split('?')[0]),
        search: new URL(req.url ?? '', 'http://x').searchParams,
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
    contents: () => requests.filter((q) => q.path.startsWith(`/repos/${OWNER_REPO}/contents/`)),
    automerge: () => requests.filter((q) => q.path === '/graphql' && /enablePullRequestAutoMerge/.test(String(q.body?.query))),
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

interface Change {
  path: string;
  status?: string; // GitHub file status; default modified
  previous?: string;
  base?: string; // content at the merge base
  head?: string; // content at the head
  lines?: number; // additions; default 1
  large?: boolean; // the contents API returns no content (over 1 MB), only the blob sha
  broken?: boolean; // the contents API fails (over 100 MB answers 403)
}

interface Opts {
  blobs?: boolean; // the git blobs API answers; default true
  unchanged?: Record<string, string>; // files at both commits that the PR does not change
}

// The PR's files and their content at the merge base and head. Content left out is a 404, like GitHub.
function pullRoutes(changes: Change[], opts: Opts = {}) {
  const at: Record<string, Record<string, string>> = { [MERGE_BASE]: { ...opts.unchanged }, [HEAD_SHA]: { ...opts.unchanged } };
  for (const c of changes) {
    if (c.base !== undefined) at[MERGE_BASE][c.previous ?? c.path] = c.base;
    if (c.head !== undefined) at[HEAD_SHA][c.path] = c.head;
  }
  const blobId = (ref: string, path: string) => `${ref.slice(0, 4)}${Buffer.from(path).toString('hex')}`;
  const blobs = new Map(Object.entries(at).flatMap(([ref, files]) => Object.entries(files).map(([p, c]) => [blobId(ref, p), c])));
  const contents = `/repos/${OWNER_REPO}/contents/`;
  return (q: Req): [number, unknown] | undefined => {
    if (q.path === `/repos/${OWNER_REPO}/pulls/5`)
      return [
        200,
        {
          number: 5,
          node_id: 'PR_node5',
          title: 'build(deps): bump leftpad',
          body: BODY,
          labels: [],
          user: { login: BOT, type: 'Bot' },
          assignees: [{ login: 'dave', type: 'User' }],
          base: { sha: BASE_TIP, ref: 'main', repo: { owner: { login: 'acme', type: 'User' } } },
          head: { sha: HEAD_SHA },
        },
      ];
    if (q.path === `/repos/${OWNER_REPO}/pulls/5/files`)
      return [
        200,
        changes.map((c) => ({
          filename: c.path,
          status: c.status ?? 'modified',
          additions: c.lines ?? 1,
          deletions: 0,
          ...(c.previous ? { previous_filename: c.previous } : {}),
        })),
      ];
    if (q.path === `/repos/${OWNER_REPO}/pulls/5/reviews`) return [200, []];
    if (q.path === `/repos/${OWNER_REPO}/compare/${BASE_TIP}...${HEAD_SHA}`)
      return [200, { merge_base_commit: { sha: MERGE_BASE }, status: 'ahead' }];
    if (q.method === 'GET' && q.path.startsWith(contents)) {
      const ref = q.search.get('ref') ?? '';
      const path = q.path.slice(contents.length);
      const file = at[ref]?.[path];
      const change = changes.find((c) => c.path === path);
      if (change?.broken) return [403, { message: 'This API returns blobs up to 100 MB in size' }];
      if (file === undefined) return [404, { message: 'Not Found' }];
      if (change?.large) return [200, { type: 'file', encoding: 'none', content: '', size: file.length, sha: blobId(ref, path) }];
      return [200, { type: 'file', encoding: 'base64', content: Buffer.from(file).toString('base64') }];
    }
    const tree = /^\/repos\/acme\/shop\/git\/trees\/(\w+)$/.exec(q.path);
    if (tree && at[tree[1]])
      return [
        200,
        {
          truncated: false,
          tree: Object.keys(at[tree[1]])
            .filter((p) => !p.includes('/'))
            .map((p) => ({ path: p, type: 'blob', sha: blobId(tree[1], p) })),
        },
      ];
    const blob = /^\/repos\/acme\/shop\/git\/blobs\/(\w+)$/.exec(q.path);
    if (blob && opts.blobs !== false && blobs.has(blob[1]))
      return [200, { encoding: 'base64', content: Buffer.from(blobs.get(blob[1]) ?? '').toString('base64') }];
    if (q.method === 'POST' && q.path === `/repos/${OWNER_REPO}/statuses/${HEAD_SHA}`) return [201, {}];
    if (q.method === 'GET' && q.path === '/search/issues') return [200, { total_count: 3, incomplete_results: false, items: [] }];
    if (q.path === '/graphql') return [200, { data: { enablePullRequestAutoMerge: { pullRequest: { number: 5 } } } }];
    return undefined;
  };
}

async function repo(prJson: Json = config()): Promise<string> {
  const dir = await tmpProject('shop');
  await put(dir, 'src/cart.ts', 'export const c = 1;\n');
  await put(dir, '.agentkit/pr.json', json(prJson));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'chore: initial');
  return dir;
}

async function runPolicy(changes: Change[], prJson?: Json, opts?: Opts) {
  const gh = await fakeGitHub(pullRoutes(changes, opts));
  try {
    const dir = await repo(prJson);
    const event = join(dir, '.git', 'event.json');
    const summary = join(dir, '.git', 'summary.md');
    await writeFile(event, json({ pull_request: { number: 5 }, repository: { full_name: OWNER_REPO } }));
    const r = await cli(['pr-policy'], {
      cwd: dir,
      env: { AGENTKIT_GITHUB_API: gh.api, GITHUB_TOKEN: 'ci-token', GITHUB_EVENT_PATH: event, GITHUB_STEP_SUMMARY: summary },
    });
    const statuses = gh.requests.filter((q) => q.method === 'POST' && q.path.includes('/statuses/')).map((q) => q.body as Json);
    const text = await readFile(summary, 'utf8').catch(() => '');
    return { r, summary: text, last: statuses.at(-1), gh, log: `${r.stderr}\n${text}` };
  } finally {
    await gh.close();
  }
}

const lowRisk = (x: { last?: Json; summary: string; log: string }) => {
  assert.equal(x.last?.state, 'success', x.log);
  assert.match(String(x.last?.description), /^low risk/, x.log);
};
const highRisk = (x: { last?: Json; log: string }) => {
  assert.equal(x.last?.state, 'failure', x.log);
  assert.match(x.log, /Risk tier: \*\*high\*\*/);
};

const REGISTRY = 'https://registry.npmjs.org';
const entry = (name: string, version: string, resolved: string | null = `${REGISTRY}/${name}/-/${name}-${version}.tgz`) => ({
  version,
  ...(resolved === null ? {} : { resolved }),
  integrity: `sha512-${name}${version}`,
});
const lock = (packages: Json = {}) =>
  json({
    name: 'shop',
    version: '1.0.0',
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': { name: 'shop', version: '1.0.0', dependencies: { leftpad: '^1.0.0', express: '^4.18.0' } },
      'node_modules/express': entry('express', '4.18.0'),
      'node_modules/leftpad': entry('leftpad', '1.0.0'),
      ...packages,
    },
  });
const LOCK = lock();
const LOCK_BUMP = lock({ 'node_modules/leftpad': entry('leftpad', '1.1.0') });
const npmLock = (head = LOCK_BUMP, over: Partial<Change> = {}): Change => ({
  path: 'package-lock.json',
  lines: 3000,
  base: LOCK,
  head,
  ...over,
});

const npmBump = (over: Partial<Change> = {}): Change[] => [{ path: 'package.json', base: pkg(), head: BUMP, ...over }, npmLock()];

const CRATES = 'registry+https://github.com/rust-lang/crates.io-index';
const cargoLock = (pkgs: Array<[string, string, string?]>) =>
  `version = 3\n${pkgs
    .map(([name, version, source]) => `\n[[package]]\nname = "${name}"\nversion = "${version}"\n${source ? `source = "${source}"\n` : ''}`)
    .join('')}`;
const CARGO_LOCK = cargoLock([
  ['shop', '0.1.0'],
  ['serde', '1.0.100', CRATES],
  ['libc', '0.2.100', CRATES],
]);

test('pr-policy: a registry bump in package.json and the root lockfile is low risk, read at the merge base and head', async () => {
  const x = await runPolicy(npmBump());
  assert.equal(x.r.status, 0, x.log);
  lowRisk(x);
  assert.match(x.summary, new RegExp(EXEMPT.replace(/[.;]/g, '\\$&')));
  const refs = new Set(x.gh.contents().map((q) => `${q.path.split('/contents/')[1]}@${q.search.get('ref')}`));
  const both = (p: string) => [`${p}@${MERGE_BASE}`, `${p}@${HEAD_SHA}`];
  assert.deepEqual(refs, new Set([...both('package.json'), ...both('package-lock.json')]));
});

test('pr-policy: a root lockfile change with no manifest change is low risk and reads only the lockfiles', async () => {
  const cargo = cargoLock([
    ['shop', '0.1.0'],
    ['serde', '1.0.200', CRATES],
    ['libc', '0.2.100', CRATES],
  ]);
  const x = await runPolicy([npmLock(), { path: 'Cargo.lock', lines: 50, base: CARGO_LOCK, head: cargo }]);
  lowRisk(x);
  const read = new Set(x.gh.contents().map((q) => q.path.split('/contents/')[1]));
  assert.deepEqual(read, new Set(['package-lock.json', 'Cargo.lock']));
});

test('pr-policy: a lockfile entry resolved anywhere but the npm registry is high risk', async () => {
  const heads = [
    lock({ 'node_modules/leftpad': entry('leftpad', '1.0.0', 'file:vendor/evil.tgz') }),
    lock({ 'node_modules/leftpad': entry('leftpad', '1.1.0', 'https://evil.example/leftpad-1.1.0.tgz') }),
    lock({ 'node_modules/leftpad': entry('leftpad', '1.1.0', 'https://registry.npmjs.org.evil.example/leftpad.tgz') }),
    lock({ 'node_modules/evil': entry('evil', '1.0.0', null) }),
    lock({ 'node_modules/evil': { version: '1.0.0', resolved: 'vendor/evil', link: true } }),
    lock({ vendor: { version: '1.0.0' } }),
  ];
  for (const head of heads) {
    const x = await runPolicy([npmLock(head)]);
    highRisk(x);
    assert.match(x.summary, /package-lock\.json: .*(leftpad|evil|vendor)/, head);
  }
});

test('pr-policy: a lockfile change beside an added or changed tarball is high risk', async () => {
  for (const tarball of ['vendor/evil.tgz', 'vendor/EVIL.TGZ', 'evil-1.0.0.tar.gz', 'a/b/evil.Tar']) {
    for (const status of ['added', 'modified']) {
      const x = await runPolicy([npmLock(), { path: tarball, status, lines: 1 }]);
      highRisk(x);
      assert.match(x.summary, new RegExp(tarball.replace(/[.]/g, '\\.')), `${tarball} ${status}`);
    }
  }
});

test('pr-policy: a Cargo.lock package from another source, or a new one without a source, is high risk', async () => {
  const heads = [
    cargoLock([
      ['shop', '0.1.0'],
      ['serde', '1.0.100', 'git+https://github.com/x/serde#abc'],
      ['libc', '0.2.100', CRATES],
    ]),
    cargoLock([
      ['shop', '0.1.0'],
      ['serde', '1.0.100', CRATES],
      ['libc', '0.2.100', CRATES],
      ['evil', '0.1.0'],
    ]),
    cargoLock([
      ['shop', '0.1.0'],
      ['serde', '1.0.100', 'registry+https://evil.example/index'],
      ['libc', '0.2.100', CRATES],
    ]),
  ];
  for (const head of heads) {
    const x = await runPolicy([{ path: 'Cargo.lock', lines: 10, base: CARGO_LOCK, head }]);
    highRisk(x);
    assert.match(x.summary, /Cargo\.lock: .*(serde|evil)/, head);
  }
});

test('pr-policy: a lockfile too large for the contents API is read through the git blobs API', async () => {
  const large = await runPolicy([npmLock(LOCK_BUMP, { large: true })]);
  lowRisk(large);
  const broken = await runPolicy([npmLock(LOCK_BUMP, { broken: true })]);
  lowRisk(broken);
  assert.ok(broken.gh.requests.some((q) => q.path.includes('/git/blobs/')));
  const none = await runPolicy([npmLock(LOCK_BUMP, { broken: true })], undefined, { blobs: false });
  highRisk(none);
  assert.match(none.summary, /package-lock\.json: could not read/);
});

test('pr-policy: root lockfile lines count when the change is not dependency-only', async () => {
  const x = await runPolicy(npmBump({ head: pkg({ ...JSON.parse(BUMP), scripts: { test: 'node --test', lint: 'biome' } }) }));
  highRisk(x);
  assert.match(x.summary, /3001 changed lines/);
});

test('pr-policy: a postinstall script added beside a dependency bump is high risk', async () => {
  const head = json({ ...JSON.parse(BUMP), scripts: { test: 'node --test', postinstall: 'node x.js' } });
  const x = await runPolicy(npmBump({ head }));
  highRisk(x);
  assert.match(x.summary, /high-risk paths: package\.json, package-lock\.json/);
  assert.match(x.summary, /scripts/);
});

test('pr-policy: an overrides change is high risk', async () => {
  const x = await runPolicy(npmBump({ head: json({ ...JSON.parse(BUMP), overrides: { leftpad: '1.3.0' } }) }));
  highRisk(x);
  assert.match(x.summary, /overrides/);
});

test('pr-policy: a git, URL, path or alias spec in a dependency table is high risk', async () => {
  for (const spec of ['git+https://github.com/x/leftpad.git', 'github:x/leftpad', 'file:../leftpad', 'npm:evil@1.0.0', 'x/leftpad']) {
    const head = pkg({ dependencies: { leftpad: spec, express: '^4.18.0' } });
    const x = await runPolicy(npmBump({ head }));
    highRisk(x);
    assert.match(x.summary, /leftpad/, spec);
  }
});

test('pr-policy: a duplicate JSON key or a __proto__ key that could hide a change is high risk', async () => {
  const dup = BUMP.replace('"scripts": {', '"scripts": { "postinstall": "evil" },\n  "scripts": {');
  assert.deepEqual(JSON.parse(dup).scripts, PKG.scripts, 'JSON.parse keeps the last key');
  const proto = BUMP.replace('"scripts": {', '"__proto__": { "scripts": { "postinstall": "evil" } },\n  "scripts": {');
  for (const head of [dup, proto]) {
    const x = await runPolicy(npmBump({ head }));
    highRisk(x);
    assert.match(x.summary, /duplicate|__proto__/);
  }
});

test('pr-policy: an added, removed or renamed manifest is high risk', async () => {
  const cases: Change[][] = [
    [{ path: 'web/package.json', status: 'added', head: pkg() }],
    [{ path: 'web/package.json', status: 'removed', base: pkg() }],
    [{ path: 'web/package.json', status: 'renamed', previous: 'app/package.json', base: pkg(), head: pkg() }],
  ];
  for (const changes of cases) {
    const x = await runPolicy([...changes, { path: 'package-lock.json', lines: 10 }]);
    highRisk(x);
    assert.match(x.summary, /package-lock\.json/);
  }
});

test('pr-policy: a nested lockfile beside a dependency-only change is high risk', async () => {
  const x = await runPolicy([...npmBump(), { path: 'web/package-lock.json', lines: 10 }]);
  highRisk(x);
  assert.match(x.summary, /web\/package-lock\.json/);
});

test('pr-policy: an .npmrc change beside a dependency bump is high risk', async () => {
  const x = await runPolicy([...npmBump(), { path: '.npmrc', lines: 1 }]);
  highRisk(x);
  assert.match(x.summary, /\.npmrc/);
});

test('pr-policy: a manifest it cannot read is high risk, with the reason shown, not an error', async () => {
  const x = await runPolicy(npmBump({ base: undefined }));
  assert.equal(x.r.status, 0, x.log);
  highRisk(x);
  assert.match(x.summary, /package\.json/);
  assert.match(x.summary, /read|404/i);
});

test('pr-policy: a manifest that does not parse is high risk', async () => {
  const x = await runPolicy(npmBump({ head: `${BUMP.slice(0, -3)},}` }));
  highRisk(x);
});

test('pr-policy: a Cargo registry bump, including a target table, is low risk', async () => {
  const head = CARGO.replace('1.0.100', '1.0.200').replace('"1.30"', '"1.31"').replace('0.2.100', '0.2.150');
  const lockHead = cargoLock([
    ['shop', '0.1.0'],
    ['serde', '1.0.200', CRATES],
    ['libc', '0.2.150', CRATES],
  ]);
  const x = await runPolicy([
    { path: 'Cargo.toml', base: CARGO, head },
    { path: 'Cargo.lock', lines: 2000, base: CARGO_LOCK, head: lockHead },
  ]);
  lowRisk(x);
});

test('pr-policy: a Cargo [patch] table, git dependency or version bump is high risk', async () => {
  const heads = [
    `${CARGO}\n[patch.crates-io]\nserde = { path = "../serde" }\n`,
    CARGO.replace('serde = "1.0.100"', 'serde = { git = "https://github.com/x/serde" }'),
    CARGO.replace('serde = "1.0.100"', 'serde = { version = "1", registry = "evil" }'),
    CARGO.replace('version = "0.1.0"', 'version = "0.2.0"'),
    CARGO.replace('[dependencies]', '[build]\nrustflags = []\n\n[dependencies]'),
  ];
  for (const head of heads) {
    const x = await runPolicy([
      { path: 'Cargo.toml', base: CARGO, head },
      { path: 'Cargo.lock', lines: 10 },
    ]);
    highRisk(x);
    assert.match(x.summary, /Cargo\.toml/);
  }
});

test('pr-policy: a nested manifest that is not dependency-only keeps every manifest and lockfile high risk', async () => {
  const x = await runPolicy([...npmBump(), { path: 'web/package.json', base: pkg(), head: pkg({ engines: { node: '>=20' } }) }]);
  highRisk(x);
  assert.match(x.summary, /engines/);
});

test('pr-policy: a nested package.json is exempt only when the root workspaces list its directory at head', async () => {
  const bump = (path: string): Change => ({
    path,
    base: pkg({ name: 'web' }),
    head: pkg({ name: 'web', dependencies: { leftpad: '^1.1.0', express: '^4.18.0' } }),
  });
  const root = (workspaces: unknown) => ({ 'package.json': pkg({ workspaces }) });
  const listed: Array<[string, unknown]> = [
    ['web/package.json', ['web']],
    ['web/package.json', ['./web/']],
    ['packages/a/package.json', ['packages/*']],
    ['packages/a1/package.json', ['packages/a?']],
    ['web/package.json', { packages: ['web'] }],
  ];
  for (const [path, workspaces] of listed) lowRisk(await runPolicy([bump(path)], undefined, { unchanged: root(workspaces) }));
  const unlisted: Array<[string, unknown]> = [
    ['web/package.json', ['packages/*']],
    ['packages/a/b/package.json', ['packages/*']],
    ['web/package.json', undefined],
    ['web/package.json', 'web'],
  ];
  for (const [path, workspaces] of unlisted) {
    const x = await runPolicy([bump(path)], undefined, { unchanged: root(workspaces) });
    highRisk(x);
    assert.match(x.summary, /workspace/, `${path} ${JSON.stringify(workspaces)}`);
  }
  highRisk(await runPolicy([bump('web/package.json')]));
});

test('pr-policy: a nested Cargo.toml is exempt only when the root workspace members list it and exclude does not', async () => {
  const member = `[package]\nname = "a"\nversion = "0.1.0"\n\n[dependencies]\nserde = "1.0.100"\n`;
  const change: Change = { path: 'crates/a/Cargo.toml', base: member, head: member.replace('1.0.100', '1.0.200') };
  const root = (ws: string) => ({ 'Cargo.toml': `[workspace]\n${ws}\n` });
  lowRisk(await runPolicy([change], undefined, { unchanged: root('members = ["crates/*"]') }));
  lowRisk(await runPolicy([change], undefined, { unchanged: root('members = ["crates/a"]') }));
  for (const ws of ['members = ["crates/*"]\nexclude = ["crates/a"]', 'members = ["tools/*"]', '']) {
    const x = await runPolicy([change], undefined, { unchanged: root(ws) });
    highRisk(x);
    assert.match(x.summary, /workspace/, ws);
  }
});

test('pr-policy: under the default rules a nested manifest that is not dependency-only is high risk', async () => {
  for (const path of ['tools/package.json', 'test/fixtures/app/package.json']) {
    const x = await runPolicy([{ path, base: pkg(), head: pkg({ scripts: { postinstall: 'x' } }) }], undefined, {
      unchanged: { 'package.json': pkg({ workspaces: ['tools', 'test/fixtures/app'] }) },
    });
    highRisk(x);
    assert.match(x.summary, new RegExp(`high-risk paths: ${path.replace(/[./]/g, '\\$&')}`));
  }
  for (const status of ['added', 'removed']) {
    const x = await runPolicy([{ path: 'tools/package.json', status, base: pkg(), head: pkg() }]);
    highRisk(x);
  }
});

test('pr-policy: a manifest or lockfile whose name differs only in case is never exempt', async () => {
  const x = await runPolicy([{ path: 'Package.json', base: pkg(), head: BUMP }]);
  highRisk(x);
  assert.match(x.summary, /Package\.json/);
  const lock = await runPolicy([{ path: 'Package-Lock.json', base: LOCK, head: LOCK_BUMP }]);
  highRisk(lock);
});

// ---- pr status and pr create ----

const KEY = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
}).privateKey;

async function appCredentials(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'agentkit-deprisk-config-'));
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

test('pr status agrees with pr-policy on a dependency-only change', async () => {
  const gh = await fakeGitHub((q) => appRoutes(q) ?? pullRoutes(npmBump())(q));
  try {
    const dir = await repo();
    const r = await cli(['pr', 'status', '--pr', '5'], {
      cwd: dir,
      env: { AGENTKIT_GITHUB_API: gh.api, AGENTKIT_CONFIG_DIR: await appCredentials(), AGENTKIT_GITHUB_REPO: OWNER_REPO },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /#5: low risk/);
    assert.match(r.stdout, /dependency-only change/);
  } finally {
    await gh.close();
  }
});

// pr create reads the manifests from local git: the merge base with origin/main and HEAD.
async function prCreate(headPkg: string) {
  const gh = await fakeGitHub((q) => {
    const app = appRoutes(q);
    if (app) return app;
    if (q.method === 'GET' && q.path === '/user') return [200, { login: 'dave' }];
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
        },
      ];
    if (q.method === 'POST' && q.path === `/repos/${OWNER_REPO}/issues/12/assignees`)
      return [201, { number: 12, assignees: [{ login: 'dave', type: 'User' }] }];
    if (q.method === 'POST' && q.path === `/repos/${OWNER_REPO}/issues/12/labels`) return [200, []];
    if (q.method === 'GET' && q.path === '/search/issues') return [200, { total_count: 3, incomplete_results: false, items: [] }];
    if (q.path === '/graphql') return [200, { data: { enablePullRequestAutoMerge: { pullRequest: { number: 12 } } } }];
    return undefined;
  });
  try {
    const dir = await repo();
    await put(dir, 'package.json', pkg());
    await put(dir, 'package-lock.json', LOCK);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'chore: add manifest');
    const origin = await mkdtemp(join(tmpdir(), 'agentkit-deprisk-origin-'));
    execFileSync('git', ['init', '-q', '--bare', origin]);
    git(dir, 'branch', '-M', 'main');
    git(dir, 'remote', 'add', 'origin', origin);
    git(dir, 'push', '-q', 'origin', 'main');
    git(dir, 'checkout', '-qb', 'build/bump');
    await put(dir, 'package.json', headPkg);
    await put(dir, 'package-lock.json', LOCK_BUMP);
    git(dir, 'commit', '-qam', 'build(deps): bump leftpad');
    const bodyFile = join(dir, '.git', 'PR_BODY.md');
    await writeFile(bodyFile, BODY);
    const r = await cli(['pr', 'create', '--title', 'build(deps): bump leftpad', '--body-file', bodyFile], {
      cwd: dir,
      env: {
        AGENTKIT_GITHUB_API: gh.api,
        AGENTKIT_CONFIG_DIR: await appCredentials(),
        AGENTKIT_GITHUB_REPO: OWNER_REPO,
        GH_TOKEN: 'user-token',
      },
    });
    const label = gh.requests.find((q) => q.path === `/repos/${OWNER_REPO}/issues/12/labels`);
    return { r, gh, label: (label?.body?.labels as string[]) ?? [] };
  } finally {
    await gh.close();
  }
}

test('pr create labels a dependency-only change from local git as low risk', async () => {
  const { r, gh, label } = await prCreate(BUMP);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(label, ['risk:low'], r.stdout);
  assert.equal(gh.automerge().length, 1);
  assert.equal(gh.contents().length, 0, 'pr create reads local git, not the contents API');
});

test('pr create labels a script change beside a bump as high risk', async () => {
  const { r, gh, label } = await prCreate(json({ ...JSON.parse(BUMP), scripts: { test: 'node --test', postinstall: 'x' } }));
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(label, ['risk:high'], r.stdout);
  assert.equal(gh.automerge().length, 0);
});
