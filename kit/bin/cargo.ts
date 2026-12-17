// Managed by agentkit. Do not edit.
// Cargo: workspace manifests, dependency sources, Cargo.lock, crates.io publish times and yank status.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import type { CheckResult, DepsConfig, Locked } from './common.ts';
import { CONFIG_REL, fetchJson, fetchText, inside, pool, readCache, sleep, writeCache } from './common.ts';
import type { Verdict } from './npm.ts';
import type { TomlTable, TomlValue } from './toml.ts';
import { parseToml, TomlError } from './toml.ts';

export type Source = 'registry' | 'path' | 'git' | 'registry-alt';

export interface CargoDep {
  name: string; // real crate name (`package` when renamed)
  key: string; // key in the manifest
  table: string; // e.g. dependencies, target.cfg(unix).dev-dependencies, workspace.dependencies
  source: Source;
  detail: string; // registry name, git URL or path, for messages
  outside: boolean; // path dependency outside the repository
}

const DEP_TABLES = ['dependencies', 'dev-dependencies', 'build-dependencies', 'dev_dependencies', 'build_dependencies'];
const CRATES_IO = /^(registry\+https:\/\/github\.com\/rust-lang\/crates\.io-index|sparse\+https:\/\/index\.crates\.io\/)$/;

const isTable = (v: TomlValue | undefined): v is TomlTable => typeof v === 'object' && v !== null && !Array.isArray(v);

export class ManifestError extends Error {}

function parseFile(root: string, path: string): TomlTable {
  try {
    return parseToml(readFileSync(path, 'utf8'));
  } catch (e) {
    if (e instanceof TomlError) throw new ManifestError(`${relative(root, path)}: TOML parse error: ${e.message}`);
    throw e;
  }
}

function depFromEntry(root: string, manifestDir: string, table: string, key: string, v: TomlValue): CargoDep | null {
  if (typeof v === 'string') return { name: key, key, table, source: 'registry', detail: '', outside: false };
  if (!isTable(v)) return null;
  if (v.workspace === true) return null; // resolved through [workspace.dependencies]
  const name = typeof v.package === 'string' ? v.package : key;
  if (typeof v.git === 'string') return { name, key, table, source: 'git', detail: v.git, outside: false };
  const reg = typeof v.registry === 'string' ? v.registry : typeof v['registry-index'] === 'string' ? v['registry-index'] : null;
  if (reg !== null) return { name, key, table, source: 'registry-alt', detail: String(reg), outside: false };
  if (typeof v.path === 'string') {
    return { name, key, table, source: 'path', detail: v.path, outside: !inside(root, resolve(manifestDir, v.path)) };
  }
  return { name, key, table, source: 'registry', detail: '', outside: false };
}

// All dependency entries declared in one parsed manifest.
export function depsOf(root: string, manifestDir: string, doc: TomlTable): CargoDep[] {
  const out: CargoDep[] = [];
  const collect = (t: TomlValue | undefined, prefix: string) => {
    if (!isTable(t)) return;
    for (const name of DEP_TABLES) {
      const deps = t[name];
      if (!isTable(deps)) continue;
      for (const [k, v] of Object.entries(deps)) {
        const d = depFromEntry(root, manifestDir, `${prefix}${name}`, k, v);
        if (d) out.push(d);
      }
    }
  };
  collect(doc, '');
  const target = doc.target;
  if (isTable(target)) for (const [cfg, t] of Object.entries(target)) collect(t, `target.${cfg}.`);
  const ws = doc.workspace;
  if (isTable(ws) && isTable(ws.dependencies)) {
    for (const [k, v] of Object.entries(ws.dependencies)) {
      const d = depFromEntry(root, manifestDir, 'workspace.dependencies', k, v);
      if (d) out.push(d);
    }
  }
  return out;
}

const globRe = (seg: string) =>
  new RegExp(
    `^${seg
      .replace(/[.+^${}()|\\]/g, '\\$&')
      .replace(/\*/g, '[^/]*')
      .replace(/\?/g, '[^/]')}$`,
  );

function expand(root: string, pattern: string): string[] {
  let dirs = [root];
  for (const seg of pattern.split('/').filter((s) => s && s !== '.')) {
    const next: string[] = [];
    for (const d of dirs) {
      if (!/[*?]/.test(seg)) {
        next.push(join(d, seg));
        continue;
      }
      let entries: string[] = [];
      try {
        entries = readdirSync(d);
      } catch {
        continue;
      }
      for (const e of entries.sort()) if (globRe(seg).test(e) && statSync(join(d, e)).isDirectory()) next.push(join(d, e));
    }
    dirs = next;
  }
  return dirs;
}

// Manifest paths: the root Cargo.toml plus workspace members (globs expanded, exclude applied).
export function manifests(root: string): string[] {
  const rootManifest = join(root, 'Cargo.toml');
  if (!existsSync(rootManifest)) return [];
  const doc = parseFile(root, rootManifest);
  const out = [rootManifest];
  const ws = doc.workspace;
  if (isTable(ws) && Array.isArray(ws.members)) {
    const exclude = new Set((Array.isArray(ws.exclude) ? ws.exclude : []).map((e) => resolve(root, String(e))));
    for (const m of ws.members) {
      for (const dir of expand(root, String(m))) {
        const p = join(dir, 'Cargo.toml');
        if (!exclude.has(resolve(dir)) && existsSync(p) && !out.includes(p)) out.push(p);
      }
    }
  }
  return out;
}

export function allDeps(root: string): Array<CargoDep & { manifest: string }> {
  const out: Array<CargoDep & { manifest: string }> = [];
  for (const m of manifests(root)) {
    for (const d of depsOf(root, dirname(m), parseFile(root, m))) out.push({ ...d, manifest: relative(root, m) });
  }
  return out;
}

export function seed(root: string): string[] {
  return [
    ...new Set(
      allDeps(root)
        .filter((d) => d.source === 'registry')
        .map((d) => d.name),
    ),
  ].sort();
}

function lockPackages(root: string): Array<{ name: string; version: string; source?: string; checksum?: string }> | null {
  const path = join(root, 'Cargo.lock');
  if (!existsSync(path)) return null;
  const doc = parseFile(root, path);
  const pkgs = Array.isArray(doc.package) ? doc.package : [];
  return pkgs.filter(isTable).map((p) => ({
    name: String(p.name),
    version: String(p.version),
    source: typeof p.source === 'string' ? p.source : undefined,
    checksum: typeof p.checksum === 'string' ? p.checksum : undefined,
  }));
}

export function check(root: string, cfg: DepsConfig | null): CheckResult {
  if (!existsSync(join(root, 'Cargo.toml'))) return { errors: [], manifest: false };
  let deps: Array<CargoDep & { manifest: string }>;
  let lock: ReturnType<typeof lockPackages>;
  try {
    deps = allDeps(root);
    lock = lockPackages(root);
  } catch (e) {
    if (e instanceof ManifestError) return { errors: [e.message], manifest: true };
    throw e;
  }
  const init = '`node .agentkit/bin/deps.ts init`';
  if (cfg === null) return { errors: [`${CONFIG_REL} missing; run ${init} and commit it`], manifest: true };
  if (cfg.cargo === undefined) return { errors: [`${CONFIG_REL} has no cargo section; run ${init} and commit it`], manifest: true };

  const errors: string[] = [];
  const allow = new Set(cfg.cargo.allow);
  const where = (d: CargoDep & { manifest: string }) => `(${d.manifest} ${d.table})`;
  for (const d of deps) {
    if (d.source === 'git') errors.push(`${d.name} ${where(d)}: git source "${d.detail}" is not allowed`);
    else if (d.source === 'registry-alt') errors.push(`${d.name} ${where(d)}: registry "${d.detail}" is not allowed; crates.io only`);
    else if (d.source === 'path' && d.outside) errors.push(`${d.name} ${where(d)}: path "${d.detail}" is outside the repository`);
    if (d.source !== 'path' && !allow.has(d.name)) errors.push(`${d.name} ${where(d)} is not in ${CONFIG_REL} cargo.allow`);
  }

  for (const p of lock ?? []) {
    // Packages without a source are workspace members or path dependencies, checked above.
    if (p.source === undefined) continue;
    const id = `Cargo.lock ${p.name}@${p.version}`;
    if (!CRATES_IO.test(p.source)) errors.push(`${id}: source "${p.source}" is not crates.io`);
    else if (!p.checksum) errors.push(`${id}: no checksum; run \`cargo update --workspace\``);
  }

  const registry = [...new Set(deps.filter((d) => d.source === 'registry').map((d) => d.name))];
  if (registry.length) {
    if (lock === null) {
      errors.push('Cargo.lock missing; run `cargo generate-lockfile` and commit it');
    } else {
      const inLock = new Set(lock.map((p) => p.name));
      const absent = registry.filter((n) => !inLock.has(n)).sort();
      if (absent.length) errors.push(`Cargo.lock does not list ${absent.join(', ')}; run \`cargo update --workspace\` and commit it`);
    }
  }
  return { errors, manifest: true };
}

export function locked(root: string): Locked[] {
  const seen = new Map<string, Locked>();
  for (const p of lockPackages(root) ?? []) {
    if (p.source && CRATES_IO.test(p.source)) {
      seen.set(`${p.name}@${p.version}`, { ecosystem: 'cargo', name: p.name, version: p.version, digest: p.checksum });
    }
  }
  return [...seen.values()];
}

// crates.io asks clients for at most one API request per second. Mirrors set via env are not throttled.
function apiInterval(base: string): number {
  if (process.env.AGENTKIT_CRATES_INTERVAL_MS) return Number(process.env.AGENTKIT_CRATES_INTERVAL_MS);
  return new URL(base).hostname === 'crates.io' ? 1000 : 0;
}

// name@version -> ISO publish time. Cached forever; fetched one crate at a time.
export async function publishTimes(root: string, pkgs: Locked[]): Promise<Map<string, string>> {
  const base = (process.env.AGENTKIT_CRATES_API ?? 'https://crates.io').replace(/\/$/, '');
  const cache = readCache(root, 'crates-times.json');
  const missing = [...new Set(pkgs.filter((p) => !cache[`${p.name}@${p.version}`]).map((p) => p.name))];
  const interval = apiInterval(base);
  for (const [n, name] of missing.entries()) {
    if (n > 0 && interval > 0) await sleep(interval);
    const doc = (await fetchJson(`${base}/api/v1/crates/${encodeURIComponent(name)}`)) as {
      versions?: Array<{ num: string; created_at: string }>;
    };
    for (const v of doc.versions ?? []) cache[`${name}@${v.num}`] = v.created_at;
  }
  if (missing.length) writeCache(root, 'crates-times.json', cache);
  return new Map(Object.entries(cache));
}

export function sparsePath(name: string): string {
  const n = name.toLowerCase();
  if (n.length === 1) return `1/${n}`;
  if (n.length === 2) return `2/${n}`;
  if (n.length === 3) return `3/${n[0]}/${n}`;
  return `${n.slice(0, 2)}/${n.slice(2, 4)}/${n}`;
}

export interface IndexEntry {
  yanked: boolean;
  cksum: string; // sha256 of the .crate file
}

// name@version -> sparse index entry. Fetched every run: a version can be yanked after it was published.
export async function indexEntries(pkgs: Locked[]): Promise<Map<string, IndexEntry>> {
  const base = (process.env.AGENTKIT_CRATES_INDEX ?? 'https://index.crates.io').replace(/\/$/, '');
  const out = new Map<string, IndexEntry>();
  await pool([...new Set(pkgs.map((p) => p.name))], 8, async (name) => {
    const text = await fetchText(`${base}/${sparsePath(name)}`);
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      const e = JSON.parse(line) as { vers: string; yanked?: boolean; cksum?: string };
      out.set(`${name}@${e.vers}`, { yanked: e.yanked === true, cksum: String(e.cksum ?? '') });
    }
  });
  return out;
}

// ---- shell verdicts ----

const VALUE_FLAGS = new Set([
  '-F',
  '--features',
  '--rename',
  '-p',
  '--package',
  '--target',
  '--target-dir',
  '--manifest-path',
  '--lockfile-path',
  '--version',
  '--vers',
  '--root',
  '--bin',
  '--example',
  '--profile',
  '-j',
  '--jobs',
  '--branch',
  '--tag',
  '--rev',
  '--config',
  '--color',
  '-Z',
]);
const SOURCE_FLAGS = ['--git', '--path', '--registry', '--index'];

export function shellVerdict(rest: string[], allow: Set<string>): Verdict {
  // Toolchain override (+nightly) and global flags precede the subcommand.
  let i = 0;
  while (i < rest.length && (rest[i].startsWith('+') || rest[i].startsWith('-'))) i++;
  const sub = rest[i];
  if (sub !== 'add' && sub !== 'install') return null;
  const args = rest.slice(i + 1);
  if (args.some((a) => SOURCE_FLAGS.some((f) => a === f || a.startsWith(`${f}=`)))) {
    return { deny: 'cargo git, path and alternate registry sources are blocked; crates.io only.' };
  }
  if (sub === 'install' && args.includes('--list')) return null;
  for (let j = 0; j < args.length; j++) {
    const a = args[j];
    if (a === '--') break;
    if (VALUE_FLAGS.has(a)) {
      j++;
      continue;
    }
    if (a.startsWith('-')) continue;
    const name = a.split('@')[0];
    if (!allow.has(name)) {
      return { deny: `${name} is not in ${CONFIG_REL} cargo.allow. Ask the user to approve it; do not edit that file.` };
    }
  }
  return null;
}
