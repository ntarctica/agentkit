// Boundary suite for dependency policy: `.agentkit/bin/deps.ts` as rendered into a project,
// the Claude Code PreToolUse hook, git hooks, the stop gate, and rendered kit files.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { init, status } from '../../src/core/index.ts';
import { VERBS } from '../../src/types.ts';
import { exists, isExecutable, read, tmpProject } from '../core/helpers.ts';

const DEPS = '.agentkit/bin/deps.ts';
const NODE_PATH = `${dirname(process.execPath)}:/usr/bin:/bin`;
const DEAD_URL = 'http://127.0.0.1:9';
const DAY = 86_400_000;

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
}

// Async: audit tests serve fake OSV/registry from this process, so the event loop must stay free.
function run(cmd: string, args: string[], opts: { cwd: string; input?: string; env?: NodeJS.ProcessEnv }): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: { PATH: NODE_PATH, ...opts.env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(opts.input ?? '');
  });
}

const deps = (dir: string, sub: string, opts: { input?: string; env?: NodeJS.ProcessEnv } = {}) =>
  run(process.execPath, [join(dir, DEPS), sub], { cwd: dir, ...opts });

const hook = (dir: string, rel: string, input = '{}') => run(join(dir, rel), [], { cwd: dir, input, env: { CLAUDE_PROJECT_DIR: dir } });

const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;

type DepMap = Record<string, string>;

const REGISTRY = 'https://registry.npmjs.org';
// Deterministic fake sha512 SRI; the fake registry serves the same value.
const integrityOf = (name: string, version: string) => `sha512-${createHash('sha512').update(`${name}@${version}`).digest('base64')}`;
const tarball = (name: string, version: string) => `${REGISTRY}/${name}/-/${name.split('/').pop()}-${version}.tgz`;
const lockEntry = (name: string, version: string) => ({ version, resolved: tarball(name, version), integrity: integrityOf(name, version) });

// package.json plus a v3 lockfile with the given non-root entries, keyed by lockfile path.
async function writeLock(
  dir: string,
  dependencies: DepMap,
  entries: Record<string, unknown>,
  rootExtra: Record<string, unknown> = {},
): Promise<void> {
  await writeFile(join(dir, 'package.json'), json({ name: 'p', version: '1.0.0', dependencies, ...rootExtra }));
  const packages = { '': { name: 'p', version: '1.0.0', dependencies, ...rootExtra }, ...entries };
  await writeFile(join(dir, 'package-lock.json'), json({ name: 'p', version: '1.0.0', lockfileVersion: 3, requires: true, packages }));
}

// package.json plus a v3 lockfile whose root entry matches it. `extra` adds lockfile-only (indirect) packages.
async function writeNpm(
  dir: string,
  manifest: { dependencies?: DepMap; devDependencies?: DepMap },
  versions: Record<string, string>,
  extra: Record<string, string> = {},
  opts: { lock?: boolean; lockRoot?: { dependencies?: DepMap; devDependencies?: DepMap } } = {},
): Promise<void> {
  await writeFile(join(dir, 'package.json'), json({ name: 'p', version: '1.0.0', ...manifest }));
  if (opts.lock === false) return;
  const packages: Record<string, unknown> = { '': { name: 'p', version: '1.0.0', ...(opts.lockRoot ?? manifest) } };
  for (const [name, version] of Object.entries({ ...versions, ...extra })) {
    packages[`node_modules/${name}`] = lockEntry(name, version);
  }
  await writeFile(join(dir, 'package-lock.json'), json({ name: 'p', version: '1.0.0', lockfileVersion: 3, requires: true, packages }));
}

interface DepsJson {
  npm: { allow: string[] };
  minReleaseAgeDays: number;
  exceptions: Array<Record<string, string>>;
}

const readDeps = async (dir: string): Promise<DepsJson> => JSON.parse(await read(dir, '.agentkit/deps.json'));
const writeDeps = (dir: string, cfg: DepsJson) => writeFile(join(dir, '.agentkit/deps.json'), json(cfg));
const allow = async (dir: string, ...names: string[]) => {
  const cfg = await readDeps(dir);
  await writeDeps(dir, { ...cfg, npm: { allow: [...cfg.npm.allow, ...names].sort() } });
};

async function project(): Promise<string> {
  const dir = await tmpProject();
  await init(dir);
  return dir;
}

// Fake OSV (POST /osv/v1/querybatch) and npm registry (GET /npm/<name>).
async function fakeServices(
  cfg: { vulns?: Record<string, string[]>; times?: Record<string, string>; integrity?: Record<string, string>; absent?: string[] } = {},
) {
  let registryGets = 0;
  const requested: string[] = [];
  let osvQueries = 0;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const url = req.url ?? '';
      res.setHeader('content-type', 'application/json');
      if (req.method === 'POST' && url === '/osv/v1/querybatch') {
        osvQueries++;
        const { queries } = JSON.parse(body) as { queries: Array<{ package: { name: string; ecosystem: string }; version: string }> };
        const results = queries.map((q) => {
          assert.equal(q.package.ecosystem, 'npm');
          const ids = cfg.vulns?.[`${q.package.name}@${q.version}`];
          return ids ? { vulns: ids.map((id) => ({ id, modified: '2026-01-01T00:00:00Z' })) } : {};
        });
        res.end(JSON.stringify({ results }));
        return;
      }
      if (req.method === 'GET' && url.startsWith('/npm/')) {
        registryGets++;
        const name = decodeURIComponent(url.slice('/npm/'.length));
        requested.push(name);
        if (cfg.absent?.includes(name)) {
          res.statusCode = 404;
          res.end('{"error":"Not found"}');
          return;
        }
        const time: Record<string, string> = {};
        const versions: Record<string, unknown> = {};
        for (const v of ['1.0.0', '1.3.0', '2.0.0']) {
          time[v] = cfg.times?.[`${name}@${v}`] ?? '2020-01-01T00:00:00.000Z';
          versions[v] = { name, version: v, dist: { integrity: cfg.integrity?.[`${name}@${v}`] ?? integrityOf(name, v) } };
        }
        res.end(JSON.stringify({ name, time, versions }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    env: { AGENTKIT_OSV_URL: `${base}/osv`, AGENTKIT_NPM_REGISTRY: `${base}/npm` },
    registryGets: () => registryGets,
    requested,
    osvQueries: () => osvQueries,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

const preToolUse = (dir: string, command: string) =>
  JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: dir });

async function decision(dir: string, command: string): Promise<'deny' | 'allow'> {
  const r = await deps(dir, 'guard', { input: preToolUse(dir, command) });
  assert.equal(r.status, 0, `guard exit for ${command}: ${r.stderr}`);
  if (r.stdout.trim() === '') return 'allow';
  const out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny', `unexpected output for ${command}: ${r.stdout}`);
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /\.agentkit\/deps\.json/);
  return 'deny';
}

// ---- rendering and init ----

test('init renders deps.ts, the PreToolUse hook, deny rules, CI steps and AGENTS.md sections', async () => {
  const dir = await project();
  assert.ok(await exists(dir, DEPS));
  assert.ok(await isExecutable(dir, '.agentkit/hooks/pre-bash.sh'));

  const settings = JSON.parse(await read(dir, '.claude/settings.json'));
  const pre = settings.hooks.PreToolUse as Array<{ matcher: string; hooks: Array<{ command: string }> }>;
  assert.ok(pre.some((h) => h.matcher === 'Bash' && h.hooks.some((x) => x.command.includes('.agentkit/hooks/pre-bash.sh'))));
  for (const rule of [
    'Edit(./.agentkit/deps.json)',
    'Write(./.agentkit/deps.json)',
    'Bash(git commit --no-verify:*)',
    'Bash(git push --no-verify:*)',
  ]) {
    assert.ok(settings.permissions.deny.includes(rule), `deny rule ${rule}`);
  }

  const ci = await read(dir, '.github/workflows/agentkit.yml');
  assert.match(ci, /node \.agentkit\/bin\/deps\.ts check/);
  assert.match(await read(dir, '.github/workflows/agentkit-full.yml'), /verbs\/audit/);

  const agents = await read(dir, 'AGENTS.md');
  assert.match(agents, /^\| `verbs\/audit` \|/m);
  assert.match(agents, /^## Tests$/m);
  assert.match(agents, /^## Dependencies$/m);
});

test('init writes the allowlist from package.json and a working verbs/audit', async () => {
  const dir = await tmpProject();
  await writeFile(
    join(dir, 'package.json'),
    json({ dependencies: { zod: '^4' }, devDependencies: { '@types/node': '^26', typescript: '^7' } }),
  );
  await init(dir);
  assert.deepEqual(await readDeps(dir), {
    npm: { allow: ['@types/node', 'typescript', 'zod'] },
    minReleaseAgeDays: 7,
    exceptions: [],
  });
  assert.ok(VERBS.includes('audit' as (typeof VERBS)[number]));
  assert.match(await read(dir, 'verbs/audit'), /node \.agentkit\/bin\/deps\.ts audit/);
  assert.equal(((await status(dir)).verbs as Record<string, string>).audit, 'implemented');
});

test('status reports a missing verbs/audit as missing', async () => {
  const dir = await project();
  await rm(join(dir, 'verbs/audit'));
  assert.equal(((await status(dir)).verbs as Record<string, string>).audit, 'missing');
});

test('deps init seeds the allowlist and refuses to overwrite', async () => {
  const dir = await project();
  const again = await deps(dir, 'init');
  assert.equal(again.status, 1);
  assert.match(again.stderr, /exists/);

  await rm(join(dir, '.agentkit/deps.json'));
  await writeNpm(dir, { dependencies: { 'left-pad': '^1.3.0' } }, { 'left-pad': '1.3.0' });
  const fresh = await deps(dir, 'init');
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.deepEqual((await readDeps(dir)).npm.allow, ['left-pad']);
});

// ---- check ----

test('check passes when there is no npm manifest', async () => {
  const dir = await project();
  const r = await deps(dir, 'check');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /no npm manifest/);
});

test('check fails naming each dependency that is not allowlisted, in every dependency field', async () => {
  const dir = await project();
  await writeNpm(
    dir,
    { dependencies: { 'left-pad': '^1.3.0' }, devDependencies: { 'is-odd': '^1.0.0' } },
    { 'left-pad': '1.3.0', 'is-odd': '1.0.0' },
  );
  const r = await deps(dir, 'check');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /left-pad/);
  assert.match(r.stderr, /is-odd/);

  await allow(dir, 'left-pad', 'is-odd');
  const ok = await deps(dir, 'check');
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /deps: ok/);
});

test('check fails with an init hint when deps.json is missing', async () => {
  const dir = await project();
  await rm(join(dir, '.agentkit/deps.json'));
  await writeNpm(dir, { dependencies: { 'left-pad': '^1.3.0' } }, { 'left-pad': '1.3.0' });
  const r = await deps(dir, 'check');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /node \.agentkit\/bin\/deps\.ts init/);
});

test('check fails when the lockfile is missing or out of sync with package.json', async () => {
  const dir = await project();
  await allow(dir, 'left-pad', 'is-odd');
  await writeNpm(dir, { dependencies: { 'left-pad': '^1.3.0' } }, {}, {}, { lock: false });
  const missing = await deps(dir, 'check');
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /package-lock\.json/);

  await writeNpm(
    dir,
    { dependencies: { 'left-pad': '^1.3.0', 'is-odd': '^1.0.0' } },
    { 'left-pad': '1.3.0' },
    {},
    {
      lockRoot: { dependencies: { 'left-pad': '^1.3.0' } },
    },
  );
  const stale = await deps(dir, 'check');
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /out of sync/);
  assert.match(stale.stderr, /is-odd/);
});

test('check rejects non-registry specs except file: paths inside the repo', async () => {
  const dir = await project();
  await allow(dir, 'gitdep', 'localdep', 'outside');
  await mkdir(join(dir, 'packages/localdep'), { recursive: true });
  await writeNpm(dir, { dependencies: { gitdep: 'github:someone/gitdep', localdep: 'file:packages/localdep' } }, { localdep: '1.0.0' });
  const git = await deps(dir, 'check');
  assert.equal(git.status, 1);
  assert.match(git.stderr, /gitdep/);
  assert.doesNotMatch(git.stderr, /localdep/);

  await writeNpm(dir, { dependencies: { localdep: 'file:packages/localdep', outside: 'file:../outside' } }, { localdep: '1.0.0' });
  const out = await deps(dir, 'check');
  assert.equal(out.status, 1);
  assert.match(out.stderr, /outside/);
});

test('check rejects a lockfile entry resolved from a host other than the npm registry', async () => {
  const dir = await project();
  await allow(dir, 'lodash');
  const evil = 'https://evil.example/lodash.tgz';
  await writeLock(dir, { lodash: '^1.0.0' }, { 'node_modules/lodash': { ...lockEntry('lodash', '1.0.0'), resolved: evil } });
  const r = await deps(dir, 'check');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /node_modules\/lodash/);
  assert.match(r.stderr, /evil\.example/);
  assert.doesNotMatch(r.stdout, /deps: ok/);
});

test('check and audit use the real name of an aliased lockfile entry; package.json aliases stay rejected', async () => {
  const dir = await project();
  await allow(dir, 'left-pad', 'aliased');
  const alias = { name: 'event-stream', ...lockEntry('event-stream', '1.0.0') };
  await writeLock(
    dir,
    { 'left-pad': '^1.0.0' },
    { 'node_modules/left-pad': lockEntry('left-pad', '1.0.0'), 'node_modules/aliased': alias },
  );
  const ok = await deps(dir, 'check');
  assert.equal(ok.status, 0, ok.stderr);

  const svc = await fakeServices({ vulns: { 'event-stream@1.0.0': ['GHSA-test-0002'] } });
  try {
    const r = await deps(dir, 'audit', { env: svc.env });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /event-stream@1\.0\.0: known vulnerability GHSA-test-0002/);
    assert.doesNotMatch(r.stderr, /aliased@/);
  } finally {
    await svc.close();
  }

  const wrong = { ...alias, resolved: tarball('aliased', '1.0.0') };
  await writeLock(
    dir,
    { 'left-pad': '^1.0.0' },
    { 'node_modules/left-pad': lockEntry('left-pad', '1.0.0'), 'node_modules/aliased': wrong },
  );
  const bad = await deps(dir, 'check');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /node_modules\/aliased/);

  await writeLock(dir, { aliased: 'npm:event-stream@1.0.0' }, { 'node_modules/aliased': alias });
  const spec = await deps(dir, 'check');
  assert.equal(spec.status, 1);
  assert.match(spec.stderr, /aliased \(dependencies\): "npm:event-stream@1\.0\.0" is not a registry package/);
});

test('check rejects a registry URL for a different name or version', async () => {
  const dir = await project();
  await allow(dir, 'lodash', '@scope/thing');
  const entries = (resolved: string) => ({
    'node_modules/lodash': { ...lockEntry('lodash', '1.0.0'), resolved },
    'node_modules/@scope/thing': lockEntry('@scope/thing', '2.0.0'),
  });
  await writeLock(dir, { lodash: '^1.0.0', '@scope/thing': '^2.0.0' }, entries(tarball('lodash', '1.0.0')));
  const ok = await deps(dir, 'check');
  assert.equal(ok.status, 0, ok.stderr);

  for (const resolved of [
    tarball('lodash-evil', '1.0.0'),
    tarball('lodash', '1.0.1'),
    'http://registry.npmjs.org/lodash/-/lodash-1.0.0.tgz',
  ]) {
    await writeLock(dir, { lodash: '^1.0.0', '@scope/thing': '^2.0.0' }, entries(resolved));
    const r = await deps(dir, 'check');
    assert.equal(r.status, 1, resolved);
    assert.match(r.stderr, /node_modules\/lodash/);
  }
});

test('check requires sha512 integrity unless the entry is bundled; resolved may be absent', async () => {
  const dir = await project();
  await allow(dir, 'lodash');
  const write = (entry: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    writeLock(dir, { lodash: '^1.0.0' }, { 'node_modules/lodash': entry, ...extra });
  const { integrity: _, ...noIntegrity } = lockEntry('lodash', '1.0.0');

  await write(noIntegrity);
  const missing = await deps(dir, 'check');
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /node_modules\/lodash.*integrity/);

  await write({ ...noIntegrity, integrity: 'sha1-AAAAAAAAAAAAAAAAAAAAAAAAAAA=' });
  const sha1 = await deps(dir, 'check');
  assert.equal(sha1.status, 1);
  assert.match(sha1.stderr, /node_modules\/lodash.*sha1/);

  await write(
    { version: '1.0.0', integrity: integrityOf('lodash', '1.0.0'), bundleDependencies: ['inner'] },
    { 'node_modules/lodash/node_modules/inner': { version: '1.0.0', inBundle: true } },
  );
  const ok = await deps(dir, 'check');
  assert.equal(ok.status, 0, ok.stderr);
});

test('audit fails when lockfile integrity differs from the registry, also from cache', async () => {
  const dir = await project();
  await allow(dir, 'left-pad');
  await writeNpm(dir, { dependencies: { 'left-pad': '^1.3.0' } }, { 'left-pad': '1.3.0' }, { 'pad-core': '2.0.0' });
  const svc = await fakeServices({ integrity: { 'pad-core@2.0.0': integrityOf('pad-core', 'tampered') } });
  try {
    const first = await deps(dir, 'audit', { env: svc.env });
    assert.equal(first.status, 1);
    assert.match(first.stderr, /pad-core@2\.0\.0: integrity/);
    assert.doesNotMatch(first.stderr, /left-pad@1\.3\.0/);
    const gets = svc.registryGets();
    const second = await deps(dir, 'audit', { env: svc.env });
    assert.equal(svc.registryGets(), gets, 'second run uses the cache');
    assert.equal(second.status, 1);
    assert.match(second.stderr, /pad-core@2\.0\.0: integrity/);
  } finally {
    await svc.close();
  }
});

test('audit fails on a lockfile version absent from the registry', async () => {
  const dir = await project();
  await allow(dir, 'left-pad');
  await writeNpm(dir, { dependencies: { 'left-pad': '^9.0.0' } }, { 'left-pad': '9.9.9' });
  const svc = await fakeServices();
  try {
    const r = await deps(dir, 'audit', { env: svc.env });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /left-pad@9\.9\.9: not in the npm registry/);
  } finally {
    await svc.close();
  }
});

// ---- review findings: lockfile bypasses ----

test('f1: check rejects npm-shrinkwrap.json at the project root', async () => {
  const dir = await project();
  await allow(dir, 'left-pad');
  await writeNpm(dir, { dependencies: { 'left-pad': '^1.3.0' } }, { 'left-pad': '1.3.0' });
  assert.equal((await deps(dir, 'check')).status, 0);
  await writeFile(join(dir, 'npm-shrinkwrap.json'), json({ lockfileVersion: 3, packages: {} }));
  const r = await deps(dir, 'check');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /npm-shrinkwrap\.json is not supported; use package-lock\.json/);
});

// Root declaring only workspaces; packages/w declares `wsDeps`.
async function writeWorkspaces(dir: string, wsDeps: DepMap, entries: Record<string, unknown> | null): Promise<void> {
  await mkdir(join(dir, 'packages/w'), { recursive: true });
  await writeFile(join(dir, 'packages/w/package.json'), json({ name: 'w', version: '1.0.0', dependencies: wsDeps }));
  await writeFile(join(dir, 'package.json'), json({ name: 'p', version: '1.0.0', workspaces: ['packages/*'] }));
  if (entries === null) {
    await rm(join(dir, 'package-lock.json'), { force: true });
    return;
  }
  const packages = {
    '': { name: 'p', version: '1.0.0', workspaces: ['packages/*'] },
    'packages/w': { name: 'w', version: '1.0.0', dependencies: wsDeps },
    'node_modules/w': { resolved: 'packages/w', link: true },
    ...entries,
  };
  await writeFile(join(dir, 'package-lock.json'), json({ name: 'p', version: '1.0.0', lockfileVersion: 3, requires: true, packages }));
}

test('f2: check verifies lockfile entries of a workspaces-only root and requires its lockfile', async () => {
  const dir = await project();
  await writeWorkspaces(dir, { lodash: '^1.0.0' }, { 'node_modules/lodash': lockEntry('lodash', '1.0.0') });
  const ok = await deps(dir, 'check');
  assert.equal(ok.status, 0, ok.stderr);

  const evil = { ...lockEntry('lodash', '1.0.0'), resolved: 'https://evil.example/lodash.tgz' };
  await writeWorkspaces(dir, { lodash: '^1.0.0' }, { 'node_modules/lodash': evil });
  const r = await deps(dir, 'check');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /evil\.example/);

  await writeWorkspaces(dir, { lodash: '^1.0.0' }, null);
  const missing = await deps(dir, 'check');
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /package-lock\.json missing/);

  await writeWorkspaces(dir, {}, null);
  const none = await deps(dir, 'check');
  assert.equal(none.status, 0, none.stderr);
});

test('f3: check rejects names outside the URL-safe set and versions that are not strict semver', async () => {
  const dir = await project();
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ name: 'lodash\\..\\evil', version: '1.0.0', resolved: tarball('lodash\\..\\evil', '1.0.0') }, /invalid package name/],
    [{ name: '@scope/..', version: '1.0.0', resolved: tarball('@scope/..', '1.0.0') }, /invalid package name/],
    [{ name: 'lo dash', version: '1.0.0', resolved: tarball('lo dash', '1.0.0') }, /invalid package name/],
    [{ name: 'x', version: '1.0.0/../../lodash/-/lodash-1.0.0', resolved: tarball('x', '1.0.0/../../lodash/-/lodash-1.0.0') }, /version/],
    [{ name: 'x', version: '01.0.0', resolved: tarball('x', '01.0.0') }, /version/],
  ];
  for (const [entry, re] of cases) {
    await writeLock(dir, {}, { 'node_modules/x': { integrity: integrityOf('x', '1.0.0'), ...entry } });
    const r = await deps(dir, 'check');
    assert.equal(r.status, 1, JSON.stringify(entry));
    assert.match(r.stderr, re, JSON.stringify(entry));
  }
  await writeLock(dir, {}, { 'node_modules/@s/x.y_z~': lockEntry('@s/x.y_z~', '1.0.0-rc.1+b.2') });
  const ok = await deps(dir, 'check');
  assert.equal(ok.status, 0, ok.stderr);
});

test('f4: check requires integrity to be exactly one sha512 token with a 64-byte digest', async () => {
  const dir = await project();
  const good = integrityOf('x', '1.0.0');
  for (const integrity of [
    `${good} sha1-AAAAAAAAAAAAAAAAAAAAAAAAAAA=`,
    `sha1-AAAAAAAAAAAAAAAAAAAAAAAAAAA= ${good}`,
    'sha512-abc',
    `${good}?opt`,
    `${good} ${good}`,
  ]) {
    await writeLock(dir, {}, { 'node_modules/x': { ...lockEntry('x', '1.0.0'), integrity } });
    const r = await deps(dir, 'check');
    assert.equal(r.status, 1, integrity);
    assert.match(r.stderr, /node_modules\/x .*integrity/, integrity);
  }
});

test('f5: inBundle is accepted only for nested entries without resolved that the bundling parent lists', async () => {
  const dir = await project();
  const parent = (bundle?: string[]) => ({ ...lockEntry('parent', '1.0.0'), ...(bundle ? { bundleDependencies: bundle } : {}) });
  const bundled = { version: '1.0.0', inBundle: true };
  const write = (entries: Record<string, unknown>) => writeLock(dir, {}, entries);

  const rejected: Array<Record<string, unknown>> = [
    { 'node_modules/b': bundled },
    { 'node_modules/parent': parent(), 'node_modules/parent/node_modules/b': { ...bundled, resolved: tarball('b', '1.0.0') } },
    { 'node_modules/parent': parent(['other']), 'node_modules/parent/node_modules/b': bundled },
    { 'node_modules/parent/node_modules/b': bundled },
    // npm ignores inBundle and reads the parent's bundleDependencies: without it, npm downloads the entry.
    { 'node_modules/parent': parent(), 'node_modules/parent/node_modules/b': bundled },
  ];
  for (const entries of rejected) {
    await write(entries);
    const r = await deps(dir, 'check');
    assert.equal(r.status, 1, JSON.stringify(entries));
    assert.match(r.stderr, /node_modules\/b.*integrity/, JSON.stringify(entries));
  }

  const accepted: Array<Record<string, unknown>> = [
    {
      'node_modules/parent': parent(['b']),
      'node_modules/parent/node_modules/b': bundled,
      'node_modules/parent/node_modules/b/node_modules/c': bundled,
    },
  ];
  for (const entries of accepted) {
    await write(entries);
    const r = await deps(dir, 'check');
    assert.equal(r.status, 0, `${JSON.stringify(entries)}: ${r.stderr}`);
  }
});

test('f5: a bundled duplicate does not hide the forged digest of an installed entry', async () => {
  const dir = await project();
  const s = await fakeServices();
  try {
    const forged = { ...lockEntry('b', '1.0.0'), integrity: integrityOf('forged', '1.0.0') };
    await writeLock(
      dir,
      {},
      {
        'node_modules/b': forged,
        'node_modules/parent': { ...lockEntry('parent', '1.0.0'), bundleDependencies: ['b'] },
        'node_modules/parent/node_modules/b': { version: '1.0.0', inBundle: true, integrity: forged.integrity },
      },
    );
    const r = await deps(dir, 'audit', { env: s.env });
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, /b@1\.0\.0: integrity .* does not match registry/);
  } finally {
    await s.close();
  }
});

test('f6: check rejects a direct dependency swapped through name, in the root and in a workspace', async () => {
  const dir = await project();
  await allow(dir, 'lodash');
  const swapped = { name: 'evil-lodash', ...lockEntry('evil-lodash', '1.0.0') };
  await writeLock(dir, { lodash: '^1.0.0' }, { 'node_modules/lodash': swapped });
  const root = await deps(dir, 'check');
  assert.equal(root.status, 1);
  assert.match(root.stderr, /node_modules\/lodash.*evil-lodash/);

  await writeWorkspaces(dir, { lodash: '^1.0.0' }, { 'packages/w/node_modules/lodash': swapped });
  const nested = await deps(dir, 'check');
  assert.equal(nested.status, 1);
  assert.match(nested.stderr, /packages\/w\/node_modules\/lodash.*evil-lodash/);

  await writeWorkspaces(dir, { lodash: '^1.0.0' }, { 'node_modules/lodash': swapped });
  const hoisted = await deps(dir, 'check');
  assert.equal(hoisted.status, 1);
  assert.match(hoisted.stderr, /node_modules\/lodash.*evil-lodash/);

  await writeWorkspaces(dir, { other: '^1.0.0' }, { 'node_modules/lodash': swapped, 'node_modules/other': lockEntry('other', '1.0.0') });
  const transitive = await deps(dir, 'check');
  assert.equal(transitive.status, 0, transitive.stderr);
});

test('f7: check rejects a link entry whose target is outside the repository', async () => {
  const dir = await project();
  await writeLock(dir, {}, { 'node_modules/x': { resolved: '../outside', link: true } });
  const r = await deps(dir, 'check');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /node_modules\/x.*outside the repository/);
});

test('f9: a package absent from the registry is a finding; bundled entries skip the registry but not OSV', async () => {
  const dir = await project();
  await allow(dir, 'left-pad');
  const entries = {
    'node_modules/left-pad': { ...lockEntry('left-pad', '1.3.0'), bundleDependencies: ['inner'] },
    'node_modules/left-pad/node_modules/inner': { version: '1.0.0', inBundle: true },
  };
  await writeLock(dir, { 'left-pad': '^1.3.0' }, entries);
  const svc = await fakeServices({ absent: ['ghost', 'inner'] });
  try {
    const ok = await deps(dir, 'audit', { env: svc.env });
    assert.equal(ok.status, 0, ok.stderr);
    assert.ok(!svc.requested.includes('inner'), 'bundled entries are not looked up in the registry');

    await writeLock(dir, { 'left-pad': '^1.3.0' }, { ...entries, 'node_modules/ghost': lockEntry('ghost', '1.0.0') });
    const r = await deps(dir, 'audit', { env: svc.env });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /ghost@1\.0\.0: not in the npm registry/);
  } finally {
    await svc.close();
  }
  const vuln = await fakeServices({ absent: ['inner'], vulns: { 'inner@1.0.0': ['GHSA-test-0003'] } });
  try {
    await writeLock(dir, { 'left-pad': '^1.3.0' }, entries);
    const r = await deps(dir, 'audit', { env: vuln.env });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /inner@1\.0\.0: known vulnerability GHSA-test-0003/);
  } finally {
    await vuln.close();
  }
});

test('f11: audit ignores the publish-time and integrity caches when CI is set', async () => {
  const dir = await project();
  await allow(dir, 'left-pad');
  const forged = integrityOf('pad-core', 'tampered');
  await writeLock(
    dir,
    { 'left-pad': '^1.3.0' },
    {
      'node_modules/left-pad': lockEntry('left-pad', '1.3.0'),
      'node_modules/pad-core': { ...lockEntry('pad-core', '2.0.0'), integrity: forged },
    },
  );
  const old = '2020-01-01T00:00:00.000Z';
  await mkdir(join(dir, '.agentkit/.state'), { recursive: true });
  await writeFile(join(dir, '.agentkit/.state/npm-times.json'), json({ 'left-pad@1.3.0': old, 'pad-core@2.0.0': old }));
  await writeFile(
    join(dir, '.agentkit/.state/npm-integrity.json'),
    json({ 'left-pad@1.3.0': integrityOf('left-pad', '1.3.0'), 'pad-core@2.0.0': forged }),
  );
  const svc = await fakeServices();
  try {
    const local = await deps(dir, 'audit', { env: svc.env });
    assert.equal(local.status, 0, 'outside CI the cache is trusted');
    const ci = await deps(dir, 'audit', { env: { ...svc.env, CI: 'true' } });
    assert.equal(ci.status, 1);
    assert.match(ci.stderr, /pad-core@2\.0\.0: integrity/);
  } finally {
    await svc.close();
  }
});

// ---- guard ----

test('guard denies installing a package that is not allowlisted and allows it once listed', async () => {
  const dir = await project();
  for (const cmd of [
    'npm i left-pad',
    'npm install --save-dev left-pad@1.3.0',
    'npm add left-pad',
    'pnpm add left-pad',
    'yarn add left-pad',
    'bun add left-pad',
  ]) {
    assert.equal(await decision(dir, cmd), 'deny', cmd);
  }
  assert.equal(await decision(dir, 'npm i @scope/thing@^2'), 'deny');
  await allow(dir, 'left-pad', '@scope/thing');
  for (const cmd of ['npm i left-pad', 'pnpm add -D left-pad@1.3.0', 'npm i @scope/thing@^2']) {
    assert.equal(await decision(dir, cmd), 'allow', cmd);
  }
});

test('guard allows lockfile installs and commands that add nothing', async () => {
  const dir = await project();
  for (const cmd of [
    'npm ci',
    'npm install',
    'npm i',
    'pnpm install --frozen-lockfile',
    'yarn install',
    'npm test',
    'ls -la',
    'git status',
  ]) {
    assert.equal(await decision(dir, cmd), 'allow', cmd);
  }
});

test('guard denies running packages that are neither installed nor allowlisted', async () => {
  const dir = await project();
  for (const cmd of [
    'npx cowsay hi',
    'npx --yes cowsay@1 hi',
    'npm exec -- cowsay hi',
    'pnpm dlx cowsay',
    'pnpx cowsay',
    'yarn dlx cowsay',
    'bunx cowsay',
  ]) {
    assert.equal(await decision(dir, cmd), 'deny', cmd);
  }
  await mkdir(join(dir, 'node_modules/.bin'), { recursive: true });
  await writeFile(join(dir, 'node_modules/.bin/cowsay'), '#!/bin/sh\n');
  await chmod(join(dir, 'node_modules/.bin/cowsay'), 0o755);
  assert.equal(await decision(dir, 'npx cowsay hi'), 'allow');
  assert.equal(await decision(dir, 'npx tsc --noEmit'), 'deny');
  await allow(dir, 'tsc');
  assert.equal(await decision(dir, 'npx tsc --noEmit'), 'allow');
});

test('guard checks every command in a chain and denies git specs and global installs', async () => {
  const dir = await project();
  await allow(dir, 'left-pad');
  assert.equal(await decision(dir, 'ls && pnpm add is-odd; echo done'), 'deny');
  assert.equal(await decision(dir, 'cd sub || npm i is-odd | cat'), 'deny');
  assert.equal(await decision(dir, 'echo "npm i is-odd"'), 'allow');
  assert.equal(await decision(dir, 'npm i github:someone/left-pad'), 'deny');
  assert.equal(await decision(dir, 'npm i https://example.com/left-pad.tgz'), 'deny');
  assert.equal(await decision(dir, 'npm i -g left-pad'), 'deny');
  assert.equal(await decision(dir, 'npm install --global left-pad'), 'deny');
});

test('guard ignores tools other than Bash', async () => {
  const dir = await project();
  const r = await deps(dir, 'guard', {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: 'x' } }),
  });
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), '');
});

test('pre-bash hook relays the guard decision', async () => {
  const dir = await project();
  const r = await hook(dir, '.agentkit/hooks/pre-bash.sh', preToolUse(dir, 'npm i left-pad'));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, 'deny');
  const ok = await hook(dir, '.agentkit/hooks/pre-bash.sh', preToolUse(dir, 'npm ci'));
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout.trim(), '');
});

// ---- audit ----

test('audit passes a clean lockfile and caches publish times', async () => {
  const dir = await project();
  await allow(dir, 'left-pad');
  await writeNpm(dir, { dependencies: { 'left-pad': '^1.3.0' } }, { 'left-pad': '1.3.0' }, { 'pad-core': '2.0.0' });
  const svc = await fakeServices();
  try {
    const first = await deps(dir, 'audit', { env: svc.env });
    assert.equal(first.status, 0, first.stderr);
    assert.equal(svc.registryGets(), 2);
    const second = await deps(dir, 'audit', { env: svc.env });
    assert.equal(second.status, 0, second.stderr);
    assert.equal(svc.registryGets(), 2, 'publish times come from the cache');
    assert.equal(svc.osvQueries(), 2, 'advisories are queried every run');
  } finally {
    await svc.close();
  }
});

test('audit fails on a known vulnerability in a direct or indirect dependency', async () => {
  const dir = await project();
  await allow(dir, 'left-pad');
  await writeNpm(dir, { dependencies: { 'left-pad': '^1.3.0' } }, { 'left-pad': '1.3.0' }, { 'pad-core': '2.0.0' });
  const svc = await fakeServices({ vulns: { 'pad-core@2.0.0': ['GHSA-test-0001'] } });
  try {
    const r = await deps(dir, 'audit', { env: svc.env });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /pad-core@2\.0\.0/);
    assert.match(r.stderr, /GHSA-test-0001/);
  } finally {
    await svc.close();
  }
});

test('audit fails on a version younger than minReleaseAgeDays', async () => {
  const dir = await project();
  await allow(dir, 'left-pad');
  await writeNpm(dir, { dependencies: { 'left-pad': '^1.3.0' } }, { 'left-pad': '1.3.0' });
  const svc = await fakeServices({ times: { 'left-pad@1.3.0': new Date(Date.now() - 2 * DAY).toISOString() } });
  try {
    const r = await deps(dir, 'audit', { env: svc.env });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /left-pad@1\.3\.0/);
    assert.match(r.stderr, /days/);
  } finally {
    await svc.close();
  }
});

test('audit honors unexpired exceptions and rejects expired ones', async () => {
  const dir = await project();
  await writeNpm(dir, { dependencies: { 'left-pad': '^1.3.0' } }, { 'left-pad': '1.3.0' }, { 'pad-core': '2.0.0' });
  const svc = await fakeServices({
    vulns: { 'pad-core@2.0.0': ['GHSA-test-0001'] },
    times: { 'left-pad@1.3.0': new Date(Date.now() - 2 * DAY).toISOString() },
  });
  const future = new Date(Date.now() + 30 * DAY).toISOString().slice(0, 10);
  const past = new Date(Date.now() - DAY).toISOString().slice(0, 10);
  const cfg = (expires: string): DepsJson => ({
    npm: { allow: ['left-pad'] },
    minReleaseAgeDays: 7,
    exceptions: [
      { kind: 'vuln', package: 'pad-core', version: '2.0.0', id: 'GHSA-test-0001', reason: 'not reachable', expires },
      { kind: 'young', package: 'left-pad', version: '1.3.0', reason: 'security fix', expires },
    ],
  });
  try {
    await writeDeps(dir, cfg(future));
    const ok = await deps(dir, 'audit', { env: svc.env });
    assert.equal(ok.status, 0, ok.stderr);

    await writeDeps(dir, cfg(past));
    const expired = await deps(dir, 'audit', { env: svc.env });
    assert.equal(expired.status, 1);
    assert.match(expired.stderr, /GHSA-test-0001/);
    assert.match(expired.stderr, /left-pad@1\.3\.0/);
  } finally {
    await svc.close();
  }
});

test('audit exits 2 when advisory or registry services are unreachable', async () => {
  const dir = await project();
  await allow(dir, 'left-pad');
  await writeNpm(dir, { dependencies: { 'left-pad': '^1.3.0' } }, { 'left-pad': '1.3.0' });
  const r = await deps(dir, 'audit', { env: { AGENTKIT_OSV_URL: DEAD_URL, AGENTKIT_NPM_REGISTRY: DEAD_URL } });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /unreachable|ECONNREFUSED|fetch failed/i);
});

test('audit runs check first and fails without network on an unlisted dependency', async () => {
  const dir = await project();
  await writeNpm(dir, { dependencies: { 'left-pad': '^1.3.0' } }, { 'left-pad': '1.3.0' });
  const r = await deps(dir, 'audit', { env: { AGENTKIT_OSV_URL: DEAD_URL, AGENTKIT_NPM_REGISTRY: DEAD_URL } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /left-pad/);
});

// ---- git hooks and stop gate ----

async function setVerb(dir: string, verb: string, body: string): Promise<void> {
  await writeFile(join(dir, 'verbs', verb), `#!/bin/sh\n${body}\n`);
  await chmod(join(dir, 'verbs', verb), 0o755);
}

test('pre-commit and the stop gate block on a dependency that is not allowlisted', async () => {
  const dir = await project();
  await setVerb(dir, 'fmt', 'exit 0');
  await setVerb(dir, 'check', 'exit 0');
  assert.equal((await hook(dir, '.githooks/pre-commit')).status, 0);
  assert.equal((await hook(dir, '.agentkit/hooks/stop-gate.sh')).status, 0);

  await writeNpm(dir, { dependencies: { 'left-pad': '^1.3.0' } }, { 'left-pad': '1.3.0' });
  const commit = await hook(dir, '.githooks/pre-commit');
  assert.equal(commit.status, 1);
  assert.match(commit.stderr, /left-pad/);
  const stop = await hook(dir, '.agentkit/hooks/stop-gate.sh');
  assert.equal(stop.status, 2);
  assert.match(stop.stderr, /left-pad/);
});

test('pre-push runs verbs/audit', async () => {
  const dir = await project();
  await setVerb(dir, 'contract', 'exit 0');
  await setVerb(dir, 'audit', 'exit 0');
  assert.equal((await hook(dir, '.githooks/pre-push')).status, 0);
  await setVerb(dir, 'audit', 'echo audit-ran >&2; exit 1');
  const r = await hook(dir, '.githooks/pre-push');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /audit-ran/);
});
