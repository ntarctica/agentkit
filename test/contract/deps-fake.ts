// Shared fixtures for the dependency policy contract tests: process runner, git base commits, and one fake
// server for OSV, the npm registry and downloads API, and the crates.io API and sparse index.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { init } from '../../src/core/index.ts';
import { tmpProject } from '../core/helpers.ts';

export const DEPS = '.agentkit/bin/deps.ts';
export const NODE_PATH = `${dirname(process.execPath)}:/usr/bin:/bin`;
export const DEAD_URL = 'http://127.0.0.1:9';
export const DAY = 86_400_000;
export const OLD = '2020-01-01T00:00:00.000Z';
export const CRATES_IO = 'registry+https://github.com/rust-lang/crates.io-index';
export const CKSUM = '0'.repeat(64);

export interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
}

export function run(cmd: string, args: string[], opts: { cwd: string; input?: string; env?: NodeJS.ProcessEnv }): Promise<Run> {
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

export const deps = (dir: string, args: string | string[], opts: { input?: string; env?: NodeJS.ProcessEnv } = {}) =>
  run(process.execPath, [join(dir, DEPS), ...(Array.isArray(args) ? args : [args])], { cwd: dir, ...opts });

export const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;

export async function put(dir: string, rel: string, content: string): Promise<void> {
  await mkdir(dirname(join(dir, rel)), { recursive: true });
  await writeFile(join(dir, rel), content);
}

export async function project(): Promise<string> {
  const dir = await tmpProject();
  await init(dir);
  return dir;
}

// Commit everything and return the sha. Hooks are off: the commit is fixture setup, not a change under test.
export function commitAll(dir: string): string {
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      cwd: dir,
      encoding: 'utf8',
    });
  git('add', '-A');
  git('commit', '-qm', 'base', '--allow-empty');
  return git('rev-parse', 'HEAD').trim();
}

// ---- npm ----

export const REGISTRY = 'https://registry.npmjs.org';
export const integrityOf = (name: string, version: string) =>
  `sha512-${createHash('sha512').update(`${name}@${version}`).digest('base64')}`;
export const tarball = (name: string, version: string) => `${REGISTRY}/${name}/-/${name.split('/').pop()}-${version}.tgz`;
export const lockEntry = (name: string, version: string, extra: Record<string, unknown> = {}) => ({
  version,
  resolved: tarball(name, version),
  integrity: integrityOf(name, version),
  ...extra,
});

// package.json with `direct` dependencies and a v3 lockfile. `entries`: lockfile key -> version or full entry.
export async function writeNpm(dir: string, direct: Record<string, string>, entries: Record<string, string | Record<string, unknown>>) {
  await put(dir, 'package.json', json({ name: 'p', version: '1.0.0', dependencies: direct }));
  const packages: Record<string, unknown> = { '': { name: 'p', version: '1.0.0', dependencies: direct } };
  for (const [key, v] of Object.entries(entries)) {
    const path = key.startsWith('node_modules/') ? key : `node_modules/${key}`;
    const name = path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length);
    packages[path] = typeof v === 'string' ? lockEntry(name, v) : { ...lockEntry(name, String(v.version)), ...v };
  }
  await put(dir, 'package-lock.json', json({ name: 'p', version: '1.0.0', lockfileVersion: 3, requires: true, packages }));
}

export interface NpmVersion {
  time?: string | null; // null: no time entry for this version
  attested?: boolean;
  installScript?: boolean;
  bundles?: string[] | true;
  deps?: Record<string, string>;
  raw?: Record<string, unknown>; // further fields of the version document, served as given
}

// ---- cargo ----

export function cargoLock(local: string[], registry: Record<string, string>): string {
  let out = 'version = 4\n';
  for (const name of local) out += `\n[[package]]\nname = "${name}"\nversion = "0.1.0"\n`;
  for (const [name, version] of Object.entries(registry)) {
    out += `\n[[package]]\nname = "${name}"\nversion = "${version}"\nsource = "${CRATES_IO}"\nchecksum = "${CKSUM}"\n`;
  }
  return out;
}

export async function writeCargo(dir: string, direct: Record<string, string>, lock: Record<string, string>) {
  const deps = Object.entries(direct)
    .map(([n, v]) => `${n} = "${v}"\n`)
    .join('');
  await put(dir, 'Cargo.toml', `[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\n${deps}`);
  await put(dir, 'Cargo.lock', cargoLock(['app'], lock));
}

export interface CrateVersion {
  time?: string;
  yanked?: boolean;
  deps?: Array<{ name: string; req: string; package?: string }>;
}

function sparsePath(name: string): string {
  const n = name.toLowerCase();
  if (n.length === 1) return `1/${n}`;
  if (n.length === 2) return `2/${n}`;
  if (n.length === 3) return `3/${n[0]}/${n}`;
  return `${n.slice(0, 2)}/${n.slice(2, 4)}/${n}`;
}

// ---- fake services ----

export interface FakeConfig {
  // OSV: "<ecosystem>:<name>@<version>" -> advisory ids. Ecosystems: npm, crates.io.
  vulns?: Record<string, string[]>;
  // OSV advisory documents: id -> affected packages and their `fixed` events.
  advisories?: Record<string, Array<{ ecosystem: string; name: string; fixed: string[] }>>;
  // npm documents. Names not listed serve versions 1.0.0, 1.3.0 and 2.0.0, published long ago.
  npm?: Record<string, { created?: string; versions: Record<string, NpmVersion> }>;
  downloads?: Record<string, number>; // npm last-week downloads; default 1,000,000
  crates?: Record<string, { created?: string; downloads?: number; versions: Record<string, CrateVersion> }>;
  absent?: string[];
  // OSV: "<ecosystem>:<name>@<version>" -> ids on a second page, reached through next_page_token.
  osvPage2?: Record<string, string[]>;
  // Answers that are not answers.
  broken?: { osv?: 'count' | 'missing' | 'entry' | 'endless'; vuln?: boolean; downloads?: unknown };
}

export async function fakeServices(cfg: FakeConfig = {}) {
  const counts = { osv: 0, osvVuln: 0, npm: 0, downloads: 0, api: 0, index: 0 };
  const requested: string[] = [];
  const crateVersions = (name: string): Record<string, CrateVersion> =>
    cfg.crates?.[name]?.versions ?? Object.fromEntries(['0.2.150', '1.0.90', '1.0.210'].map((v) => [v, {}]));
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const url = decodeURIComponent(req.url ?? '');
      res.setHeader('content-type', 'application/json');
      const notFound = () => {
        res.statusCode = 404;
        res.end('{"error":"Not found"}');
      };
      if (req.method === 'POST' && url === '/osv/v1/querybatch') {
        counts.osv++;
        const { queries } = JSON.parse(body) as {
          queries: Array<{ package: { name: string; ecosystem: string }; version: string; page_token?: string }>;
        };
        const vulns = (ids: string[]) => ids.map((id) => ({ id, modified: '2026-01-01T00:00:00Z' }));
        const results: unknown[] = queries.map((q) => {
          const k = `${q.package.ecosystem}:${q.package.name}@${q.version}`;
          if (cfg.broken?.osv === 'endless') return { next_page_token: 'again' };
          if (q.page_token === 'p2') return { vulns: vulns(cfg.osvPage2?.[k] ?? []) };
          const ids = cfg.vulns?.[k];
          return { ...(ids ? { vulns: vulns(ids) } : {}), ...(cfg.osvPage2?.[k] ? { next_page_token: 'p2' } : {}) };
        });
        if (cfg.broken?.osv === 'missing') return res.end('{}');
        if (cfg.broken?.osv === 'count') results.push({});
        if (cfg.broken?.osv === 'entry') results[0] = { vulns: 'none' };
        res.end(JSON.stringify({ results }));
        return;
      }
      const vuln = /^\/osv\/v1\/vulns\/(.+)$/.exec(url);
      if (req.method === 'GET' && vuln) {
        counts.osvVuln++;
        // Every id OSV returns has a document; one not configured here affects nothing this suite checks.
        const affected = cfg.advisories?.[vuln[1]] ?? [];
        if (cfg.broken?.vuln) return res.end(JSON.stringify({ id: vuln[1], affected: [{ package: 'foo', ranges: 'x' }] }));
        res.end(
          JSON.stringify({
            id: vuln[1],
            affected: affected.map((a) => ({
              package: { name: a.name, ecosystem: a.ecosystem },
              ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, ...a.fixed.map((fixed) => ({ fixed }))] }],
            })),
          }),
        );
        return;
      }
      const dl = /^\/downloads\/point\/last-week\/(.+)$/.exec(url);
      if (req.method === 'GET' && dl) {
        counts.downloads++;
        if (cfg.absent?.includes(dl[1])) return notFound();
        const downloads = cfg.broken && 'downloads' in cfg.broken ? cfg.broken.downloads : (cfg.downloads?.[dl[1]] ?? 1_000_000);
        res.end(JSON.stringify({ package: dl[1], downloads }));
        return;
      }
      if (req.method === 'GET' && url.startsWith('/npm/')) {
        counts.npm++;
        const name = url.slice('/npm/'.length);
        requested.push(name);
        if (cfg.absent?.includes(name)) return notFound();
        const spec = cfg.npm?.[name] ?? { versions: { '1.0.0': {}, '1.3.0': {}, '2.0.0': {} } };
        const time: Record<string, string> = { created: spec.created ?? OLD, modified: OLD };
        const versions: Record<string, unknown> = {};
        for (const [v, m] of Object.entries(spec.versions)) {
          if (m.time !== null) time[v] = m.time ?? OLD;
          versions[v] = {
            name,
            version: v,
            ...(m.installScript ? { hasInstallScript: true, scripts: { install: 'node-gyp rebuild' } } : {}),
            ...(m.bundles ? { bundleDependencies: m.bundles } : {}),
            dependencies: m.deps ?? {},
            dist: {
              integrity: integrityOf(name, v),
              ...(m.attested
                ? { attestations: { url: `https://registry.npmjs.org/-/npm/v1/attestations/${name}@${v}`, provenance: {} } }
                : {}),
            },
            ...(m.raw ?? {}),
          };
        }
        res.end(JSON.stringify({ name, time, versions }));
        return;
      }
      const api = /^\/crates\/api\/v1\/crates\/([^/]+)$/.exec(url);
      if (req.method === 'GET' && api) {
        counts.api++;
        assert.ok(req.headers['user-agent'], 'crates.io requires a user-agent');
        const name = api[1];
        if (cfg.absent?.includes(name)) return notFound();
        const spec = cfg.crates?.[name];
        const versions = Object.entries(crateVersions(name)).map(([num, v]) => ({
          num,
          created_at: v.time ?? OLD,
          yanked: v.yanked === true,
        }));
        res.end(
          JSON.stringify({ crate: { name, created_at: spec?.created ?? OLD, recent_downloads: spec?.downloads ?? 1_000_000 }, versions }),
        );
        return;
      }
      const idx = /^\/index\/(.+)$/.exec(url);
      if (req.method === 'GET' && idx) {
        counts.index++;
        const name = idx[1].split('/').pop() ?? '';
        if (idx[1] !== sparsePath(name) || cfg.absent?.includes(name)) return notFound();
        res.setHeader('content-type', 'text/plain');
        const lines = Object.entries(crateVersions(name)).map(([vers, v]) =>
          JSON.stringify({
            name,
            vers,
            deps: (v.deps ?? []).map((d) => ({ kind: 'normal', optional: false, ...d })),
            cksum: CKSUM,
            features: {},
            yanked: v.yanked === true,
          }),
        );
        res.end(`${lines.join('\n')}\n`);
        return;
      }
      notFound();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    env: {
      AGENTKIT_OSV_URL: `${base}/osv`,
      AGENTKIT_NPM_REGISTRY: `${base}/npm`,
      AGENTKIT_NPM_DOWNLOADS: `${base}/downloads`,
      AGENTKIT_CRATES_API: `${base}/crates`,
      AGENTKIT_CRATES_INDEX: `${base}/index`,
      AGENTKIT_CRATES_INTERVAL_MS: '0',
    },
    counts,
    requested,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

export const DEAD_ENV = {
  AGENTKIT_OSV_URL: DEAD_URL,
  AGENTKIT_NPM_REGISTRY: DEAD_URL,
  AGENTKIT_NPM_DOWNLOADS: DEAD_URL,
  AGENTKIT_CRATES_API: DEAD_URL,
  AGENTKIT_CRATES_INDEX: DEAD_URL,
};

// Run the audit with fake services, closing them afterwards. Each call stands for its own registry, so the
// registry caches of an earlier call are removed first.
export async function audit(dir: string, cfg: FakeConfig, env: NodeJS.ProcessEnv = {}, args: string[] = []): Promise<Run> {
  await rm(join(dir, '.agentkit/.state'), { recursive: true, force: true });
  const svc = await fakeServices(cfg);
  try {
    return await deps(dir, ['audit', ...args], { env: { ...svc.env, ...env } });
  } finally {
    await svc.close();
  }
}

// ---- guard ----

export async function decide(dir: string, payload: Record<string, unknown>): Promise<{ decision: 'deny' | 'allow'; reason: string }> {
  const r = await deps(dir, 'guard', { input: JSON.stringify({ hook_event_name: 'PreToolUse', cwd: dir, ...payload }) });
  assert.equal(r.status, 0, r.stderr);
  if (r.stdout.trim() === '') return { decision: 'allow', reason: '' };
  const out = JSON.parse(r.stdout).hookSpecificOutput;
  assert.equal(out.permissionDecision, 'deny', r.stdout);
  return { decision: 'deny', reason: String(out.permissionDecisionReason) };
}

export const bash = async (dir: string, command: string) => (await decide(dir, { tool_name: 'Bash', tool_input: { command } })).decision;
