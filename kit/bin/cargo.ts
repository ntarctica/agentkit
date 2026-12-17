// Managed by agentkit. Do not edit.
// Cargo: workspace manifests, dependency sources and Cargo.lock. Registry lookups are in crates.ts.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import type { CheckResult, Locked } from './common.ts';
import { expand, inside } from './common.ts';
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
// TOML tables have no prototype, so String() on one throws. Non-strings become their JSON text.
const str = (v: TomlValue | undefined): string => (typeof v === 'string' ? v : JSON.stringify(v ?? null));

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

// Manifest paths: the root Cargo.toml plus workspace members (globs expanded, exclude applied).
export function manifests(root: string): string[] {
  const rootManifest = join(root, 'Cargo.toml');
  if (!existsSync(rootManifest)) return [];
  const doc = parseFile(root, rootManifest);
  const out = [rootManifest];
  const ws = doc.workspace;
  if (isTable(ws) && Array.isArray(ws.members)) {
    const exclude = new Set((Array.isArray(ws.exclude) ? ws.exclude : []).map((e) => resolve(root, str(e))));
    for (const m of ws.members) {
      for (const dir of expand(root, str(m))) {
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

// Package names of workspace members and of path dependencies inside the repository, followed transitively.
function localCrates(root: string): Set<string> {
  return local(root).names;
}

// Manifests Cargo.lock covers: the workspace and path dependencies inside the repository, transitively.
export function localManifests(root: string): string[] {
  return [...local(root).seen];
}

function local(root: string): { names: Set<string>; seen: Set<string> } {
  const names = new Set<string>();
  const queue = manifests(root);
  const seen = new Set<string>();
  for (let m = queue.shift(); m !== undefined; m = queue.shift()) {
    if (seen.has(m) || !existsSync(m)) continue;
    seen.add(m);
    const doc = parseFile(root, m);
    if (isTable(doc.package) && typeof doc.package.name === 'string') names.add(doc.package.name);
    for (const d of depsOf(root, dirname(m), doc)) {
      if (d.source === 'path' && !d.outside) queue.push(join(resolve(dirname(m), d.detail), 'Cargo.toml'));
    }
  }
  return { names, seen };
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

type LockPackage = { name: string; version: string; source?: string; checksum?: string; dependencies: string[] };

function lockPackages(root: string): LockPackage[] | null {
  const path = join(root, 'Cargo.lock');
  if (!existsSync(path)) return null;
  return lockPackagesOf(parseFile(root, path));
}

function lockPackagesOf(doc: TomlTable): LockPackage[] {
  const pkgs = Array.isArray(doc.package) ? doc.package : [];
  return pkgs.filter(isTable).map((p) => ({
    name: str(p.name),
    version: str(p.version),
    source: typeof p.source === 'string' ? p.source : undefined,
    checksum: typeof p.checksum === 'string' ? p.checksum : undefined,
    dependencies: Array.isArray(p.dependencies) ? p.dependencies.map(str) : [],
  }));
}

// `x.workspace = true` in a local crate must name a dependency of the root workspace. Cargo also accepts one
// inherited from another workspace root above a path dependency, whose manifest nothing here reads.
function foreignInherits(root: string): string[] {
  const ws = parseFile(root, join(root, 'Cargo.toml')).workspace;
  const known = isTable(ws) && isTable(ws.dependencies) ? ws.dependencies : {};
  const errors: string[] = [];
  for (const m of localManifests(root)) {
    const doc = parseFile(root, m);
    const tables = [doc, ...(isTable(doc.target) ? Object.values(doc.target) : [])].filter(isTable);
    for (const deps of tables.flatMap((t) => DEP_TABLES.map((name) => t[name])).filter(isTable)) {
      for (const [k, v] of Object.entries(deps)) {
        if (isTable(v) && v.workspace === true && !Object.hasOwn(known, k)) {
          errors.push(`${k} (${relative(root, m)}): inherited from a workspace other than the root`);
        }
      }
    }
  }
  return errors;
}

export function check(root: string): CheckResult {
  if (!existsSync(join(root, 'Cargo.toml'))) return { errors: [], manifest: false };
  let deps: Array<CargoDep & { manifest: string }>;
  let lock: ReturnType<typeof lockPackages>;
  let local: Set<string>;
  try {
    deps = allDeps(root);
    lock = lockPackages(root);
    local = localCrates(root);
  } catch (e) {
    if (e instanceof ManifestError) return { errors: [e.message], manifest: true };
    throw e;
  }
  const errors: string[] = [];
  const where = (d: CargoDep & { manifest: string }) => `(${d.manifest} ${d.table})`;
  for (const d of deps) {
    if (d.source === 'git') errors.push(`${d.name} ${where(d)}: git source "${d.detail}" is not allowed`);
    else if (d.source === 'registry-alt') errors.push(`${d.name} ${where(d)}: registry "${d.detail}" is not allowed; crates.io only`);
    else if (d.source === 'path' && d.outside) errors.push(`${d.name} ${where(d)}: path "${d.detail}" is outside the repository`);
  }

  errors.push(...foreignInherits(root));
  for (const p of lock ?? []) {
    const id = `Cargo.lock ${p.name}@${p.version}`;
    if (p.source === undefined) {
      if (!local.has(p.name)) errors.push(`${id}: no source, and not a workspace member or path dependency in the repository`);
      continue;
    }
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

function lockedFrom(pkgs: LockPackage[]): Locked[] {
  const seen = new Map<string, Locked>();
  for (const p of pkgs) {
    if (p.source && CRATES_IO.test(p.source)) {
      seen.set(`${p.name}@${p.version}`, {
        ecosystem: 'cargo',
        name: p.name,
        version: p.version,
        digest: p.checksum,
        // A Cargo.lock dependency is "name", "name version" or "name version (source)".
        lockDeps: p.dependencies.map((d) => d.split(' ')[0]),
        raw: { source: p.source, checksum: p.checksum, dependencies: p.dependencies },
      });
    }
  }
  return [...seen.values()];
}

export const locked = (root: string): Locked[] => lockedFrom(lockPackages(root) ?? []);

// The base Cargo.lock's crates.io packages; null when the text is absent or does not parse.
export function lockedText(text: string | null): Locked[] | null {
  if (text === null) return null;
  try {
    return lockedFrom(lockPackagesOf(parseToml(text)));
  } catch {
    return null;
  }
}

// Registry crates declared directly in any manifest Cargo.lock covers (workspace members and in-repo path
// dependencies, transitively), by real name.
export function declared(root: string): string[] {
  const out = new Set<string>();
  for (const m of localManifests(root)) {
    for (const d of depsOf(root, dirname(m), parseFile(root, m))) if (d.source === 'registry') out.add(d.name);
  }
  return [...out].sort();
}

// ---- shell verdicts ----

const SOURCE_FLAGS = ['--git', '--path', '--registry', '--index'];

// `cargo add` of a crates.io crate is allowed; the audit checks what lands in Cargo.lock. `cargo install`
// is a global install and is denied, as are git, path and alternate registry sources.
export function shellVerdict(rest: string[]): Verdict {
  // Toolchain override (+nightly) and global flags precede the subcommand.
  let i = 0;
  while (i < rest.length && (rest[i].startsWith('+') || rest[i].startsWith('-'))) i++;
  const sub = rest[i];
  if (sub !== 'add' && sub !== 'install') return null;
  const args = rest.slice(i + 1);
  if (args.some((a) => SOURCE_FLAGS.some((f) => a === f || a.startsWith(`${f}=`)))) {
    return { deny: 'cargo git, path and alternate registry sources are blocked; crates.io only.' };
  }
  if (sub === 'install' && !args.includes('--list')) {
    return { deny: 'global installs are blocked (cargo install); add the crate to the project instead.' };
  }
  return null;
}
