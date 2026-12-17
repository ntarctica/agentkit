// Dependency-only changes. The required `gate` check runs the dependency audit on every PR that changes
// dependencies and judges the dependencies themselves; pr-policy only decides whether a change is dependency-only.
// The audit also verifies that every changed lock entry says exactly what the registry says about that version
// (bin, install scripts, dependencies and the rest), so these rules do not compare entries with the registry.
// It accepts a few exact shapes and sends everything else to a person: npm and Cargo read many spec and lockfile
// forms as paths, URLs or tarballs, and recognising those is harder than recognising the registry ones.
// depChange() never throws: a read or parse failure is a reason, and nothing is exempt.
import { parseToml } from '../core/toml.ts';
import { pathKey } from './glob.ts';
import type { PrFile } from './policy.ts';

export interface DepChange {
  exempt: string[]; // manifests and root lockfiles that do not count as high-risk paths
  reason: string;
}

type Side = 'base' | 'head';
export type Reader = (path: string, side: Side) => Promise<string>;
type Obj = Record<string, unknown>;

export const DEP_ONLY = 'dependency-only change; the audit in gate judges it';
// The audit reads only these; a nested lockfile is in ALWAYS_HIGH.
export const ROOT_LOCKFILES = ['package-lock.json', 'Cargo.lock'];
const MANIFESTS = ['package.json', 'Cargo.toml'];
const NPM_TABLES = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
const CARGO_TABLES = ['dependencies', 'dev-dependencies', 'build-dependencies'];
const NPM_SPEC = /^[\^~]?\d+\.\d+\.\d+$/;
const CARGO_VERSION = /^[\^~=]?\d+(\.\d+){0,2}$/;
const CARGO_SPEC_KEYS = new Set(['version', 'features', 'optional', 'default-features', 'default_features', 'workspace']);
const LOCK_FIELDS = new Set(
  'version resolved integrity dev optional devOptional peer license engines os cpu libc bin funding dependencies optionalDependencies peerDependencies peerDependenciesMeta deprecated hasInstallScript'.split(
    ' ',
  ),
);
const NPM_NAME = '(?:@[A-Za-z0-9~-][A-Za-z0-9._~-]*/)?[A-Za-z0-9~-][A-Za-z0-9._~-]*';
const MODULE_PATH = new RegExp(`^node_modules/${NPM_NAME}(?:/node_modules/${NPM_NAME})*$`);
const STRICT_SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const SHA512 = /^sha512-[A-Za-z0-9+/]{86}==$/;
const CRATES_IO = 'registry+https://github.com/rust-lang/crates.io-index';
const CARGO_LOCK_FIELDS = new Set(['name', 'version', 'source', 'checksum', 'dependencies']);
// A committed tarball or node_modules file can be what a lockfile or a package manager picks up.
const VENDORED = /(^|\/)node_modules(\/|$)|\.(?:tgz|tar\.gz|tar)$/i;
// Specs a lock entry declares for its own dependencies: only the characters of semver ranges and tags. npm reads
// `:`, `/`, `\\`, a leading `.` or a tarball name as a URL, git, alias, path or file.
const ENTRY_SPEC_TABLES = ['dependencies', 'optionalDependencies', 'peerDependencies'];
const RANGE_SPEC = /^(?!\s*\.)(?!.*\.(?:tgz|tar\.gz|tar)\s*$)[0-9A-Za-z^~<>=|*+. -]*$/i;

const base = (path: string) => path.slice(path.lastIndexOf('/') + 1);
// Names match whatever their case: a case-insensitive file system reads `Package.json` as `package.json`.
export const isManifest = (path: string) => MANIFESTS.some((m) => pathKey(m) === pathKey(base(path)));
const isLockfile = (path: string) => ROOT_LOCKFILES.some((l) => pathKey(l) === pathKey(base(path)));
// Manifests at any depth, and lockfiles other than the root ones the audit reads: high risk unless exempt.
export const dependencyFile = (path: string) => isManifest(path) || (isLockfile(path) && !ROOT_LOCKFILES.includes(path));
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const without = (o: Obj, keys: string[]) => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));
const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

// JSON.parse keeps the last of duplicate keys and makes `__proto__` an own key; either can hide a change from a
// reader or a tool that parses differently. Scans valid JSON only (parse first).
function jsonKeyProblem(text: string): string | null {
  const stack: Array<Set<string> | null> = []; // keys per open object; null for arrays
  let key = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      const top = stack.at(-1);
      if (key && top) {
        const k = JSON.parse(text.slice(i, j + 1)) as string;
        if (k === '__proto__') return 'has a __proto__ key';
        if (top.has(k)) return `duplicate key "${k}"`;
        top.add(k);
        key = false;
      }
      i = j;
    } else if (c === '{') {
      stack.push(new Set());
      key = true;
    } else if (c === '[') stack.push(null);
    else if (c === '}' || c === ']') stack.pop();
    else if (c === ',') key = stack.at(-1) != null;
  }
  return null;
}

function parseJson(text: string): Obj {
  const doc = JSON.parse(text) as unknown;
  if (!isObj(doc)) throw new Error('not a JSON object');
  const problem = jsonKeyProblem(text);
  if (problem) throw new Error(problem);
  return doc;
}

// src/core/toml.ts assigns `__proto__` keys onto the prototype chain; reject them, escaped forms included, before parsing.
function parseCargo(text: string): Obj {
  if (/__proto__|\\[uU]/.test(text)) throw new Error('has a __proto__ key or a unicode escape');
  return parseToml(text) as Obj;
}

// Removes the dependency tables from a parsed manifest; returns them by label.
function takeTables(doc: Obj, cargo: boolean): Map<string, unknown> {
  const out = new Map<string, unknown>();
  const take = (o: Obj, key: string, label: string) => {
    if (Object.hasOwn(o, key)) out.set(label, o[key]);
    delete o[key];
  };
  if (!cargo) {
    for (const t of NPM_TABLES) take(doc, t, t);
    return out;
  }
  for (const t of CARGO_TABLES) take(doc, t, t);
  if (isObj(doc.workspace)) take(doc.workspace, 'dependencies', 'workspace.dependencies');
  const target = doc.target;
  if (isObj(target)) {
    for (const [cfg, v] of Object.entries(target)) {
      if (!isObj(v)) continue;
      for (const t of CARGO_TABLES) take(v, t, `target.${cfg}.${t}`);
      // A target entry that held only dependency tables is a dependency change.
      if (!Object.keys(v).length) delete target[cfg];
    }
    if (!Object.keys(target).length) delete doc.target;
  }
  return out;
}

function registrySpec(cargo: boolean, spec: unknown): boolean {
  if (!cargo) return typeof spec === 'string' && NPM_SPEC.test(spec);
  if (typeof spec === 'string') return CARGO_VERSION.test(spec);
  if (!isObj(spec) || !Object.keys(spec).every((k) => CARGO_SPEC_KEYS.has(k))) return false;
  if (Object.hasOwn(spec, 'workspace')) return spec.workspace === true && !Object.hasOwn(spec, 'version');
  return typeof spec.version === 'string' && CARGO_VERSION.test(spec.version);
}

// Why a manifest change is not dependency-only, or null when it is. Key order counts outside the dependency
// tables: `exports` and `imports` conditions match in order.
export function manifestProblem(path: string, before: string, after: string): string | null {
  const cargo = base(path) === 'Cargo.toml';
  let a: Obj;
  let b: Obj;
  try {
    a = cargo ? parseCargo(before) : parseJson(before);
    b = cargo ? parseCargo(after) : parseJson(after);
  } catch (e) {
    return `does not parse: ${(e as Error).message}`;
  }
  const [ta, tb] = [takeTables(a, cargo), takeTables(b, cargo)];
  if (!same(a, b)) {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => !same(a[k], b[k]));
    return keys.length ? `${keys.slice(0, 5).join(', ')} changed` : 'key order changed';
  }
  for (const [label, table] of tb) {
    if (!isObj(table)) return `${label} is not a table`;
    const prev = ta.get(label);
    for (const [name, spec] of Object.entries(table)) {
      if (isObj(prev) && Object.hasOwn(prev, name) && same(prev[name], spec)) continue;
      if (!registrySpec(cargo, spec)) return `${label}.${name} is not a registry spec`;
    }
  }
  return null;
}

// Workspace globs as the audit expands them: `*` and `?` within one path segment.
const segments = (p: string) => p.split('/').filter((s) => s && s !== '.');
const segment = (glob: string) =>
  new RegExp(
    `^${glob
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '[^/]*')
      .replace(/\?/g, '[^/]')}$`,
  );
function dirMatches(dir: string, glob: string): boolean {
  const [d, g] = [segments(dir), segments(glob)];
  return d.length === g.length && g.every((seg, i) => segment(seg).test(d[i]));
}

async function npmWorkspace(dir: string, read: Reader): Promise<boolean> {
  const ws = parseJson(await read('package.json', 'head')).workspaces;
  const globs = strings(isObj(ws) ? ws.packages : ws);
  const negated = globs.filter((g) => g.startsWith('!')).map((g) => g.slice(1));
  return globs.some((g) => !g.startsWith('!') && dirMatches(dir, g)) && !negated.some((g) => dirMatches(dir, g));
}

// The audit reads a nested manifest only as a workspace member of the root manifest at head.
async function workspaceProblem(path: string, read: Reader): Promise<string | null> {
  const dir = path.slice(0, path.lastIndexOf('/'));
  const root = base(path) === 'package.json' ? 'package.json' : 'Cargo.toml';
  let listed: boolean;
  try {
    if (root === 'package.json') listed = await npmWorkspace(dir, read);
    else {
      const doc = parseCargo(await read(root, 'head'));
      const ws = isObj(doc.workspace) ? doc.workspace : {};
      const excluded = strings(ws.exclude).some((e) => segments(e).join('/') === segments(dir).join('/'));
      listed = strings(ws.members).some((m) => dirMatches(dir, m)) && !excluded;
    }
  } catch (e) {
    return `root ${root} workspace unreadable (${(e as Error).message})`;
  }
  return listed ? null : `${dir} is not a workspace member of the root ${root}`;
}

// The package a node_modules key installs, read segment by segment: `node_modules/@a/b/node_modules/c` is c, and
// `node_modules/@evilnode_modules/x` is @evilnode_modules/x. The key already matched MODULE_PATH.
function lockKeyName(key: string): string {
  const segs = key.split('/');
  let name = '';
  for (let i = 0; i < segs.length; ) {
    const n = segs[i + 1]?.startsWith('@') ? 2 : 1;
    name = segs.slice(i + 1, i + 1 + n).join('/');
    i += 1 + n;
  }
  return name;
}

// A node_modules entry: listed fields only, the npm registry tarball for the name in its key, one sha512, and no
// install script the base entry did not have.
function moduleEntryProblem(key: string, prev: unknown, entry: unknown): string | null {
  if (!isObj(entry)) return 'is not an object';
  const extra = Object.keys(entry).filter((k) => !LOCK_FIELDS.has(k));
  if (extra.length) return `has fields ${extra.join(', ')}`;
  const { version } = entry;
  if (typeof version !== 'string' || !STRICT_SEMVER.test(version)) return 'version is not strict semver';
  const name = lockKeyName(key);
  if (entry.resolved !== `https://registry.npmjs.org/${name}/-/${base(name)}-${version}.tgz`)
    return 'resolved is not its npm registry tarball';
  if (typeof entry.integrity !== 'string' || !SHA512.test(entry.integrity)) return 'integrity is not one sha512 digest';
  if (entry.hasInstallScript !== undefined && !(isObj(prev) && prev.hasInstallScript === entry.hasInstallScript))
    return 'gains an install script';
  for (const t of ENTRY_SPEC_TABLES) {
    if (entry[t] === undefined) continue;
    if (!isObj(entry[t])) return `${t} is not an object`;
    const old = isObj(prev) && isObj(prev[t]) ? prev[t] : {};
    for (const [dep, spec] of Object.entries(entry[t])) {
      if (Object.hasOwn(old, dep) && same(old[dep], spec)) continue;
      if (typeof spec !== 'string' || !RANGE_SPEC.test(spec)) return `${t}.${dep} is not a registry spec`;
    }
  }
  return null;
}

// The root entry "" or a workspace entry: changed only in dependency fields, which equal the manifest at head.
async function projectEntryProblem(key: string, prev: unknown, entry: unknown, read: Reader): Promise<string | null> {
  const label = key ? `workspace entry ${key}` : 'root entry';
  if (!isObj(prev) || !isObj(entry)) return `${label} is added or removed`;
  if (!same(without(prev, NPM_TABLES), without(entry, NPM_TABLES))) return `${label} changed outside its dependency fields`;
  const manifest = parseJson(await read(key ? `${key}/package.json` : 'package.json', 'head'));
  // An empty table and an absent one say the same; order within a table does not matter to npm.
  const sorted = (v: unknown) => (isObj(v) && Object.keys(v).length ? Object.entries(v).sort(([x], [y]) => (x < y ? -1 : 1)) : undefined);
  const differ = NPM_TABLES.filter((t) => !same(sorted(entry[t]), sorted(manifest[t])));
  return differ.length ? `${label} ${differ.join(', ')} differ from the manifest at head` : null;
}

// package-lock.json version 3: only packages change, and every new, changed or removed key is a dependency path
// at the root or in a declared workspace that the base already locks.
export async function npmLockProblem(before: string, after: string, read: Reader): Promise<string | null> {
  const [a, b] = [parseJson(before), parseJson(after)];
  if (a.lockfileVersion !== 3 || b.lockfileVersion !== 3) return 'lockfileVersion is not 3 at the base and the head';
  if (!same(without(a, ['packages']), without(b, ['packages']))) return 'fields other than packages changed';
  const [pa, pb] = [isObj(a.packages) ? a.packages : {}, isObj(b.packages) ? b.packages : {}];
  const workspace = async (dir: string) => dir !== '' && Object.hasOwn(pa, dir) && !VENDORED.test(dir) && (await npmWorkspace(dir, read));
  for (const key of new Set([...Object.keys(pa), ...Object.keys(pb)])) {
    if (Object.hasOwn(pa, key) && Object.hasOwn(pb, key) && same(pa[key], pb[key])) continue;
    const at = key.indexOf('node_modules/');
    if (at === -1) {
      if (key !== '' && !(await workspace(key))) return `${key} is not a dependency path or a declared workspace`;
      const problem = await projectEntryProblem(key, pa[key], pb[key], read);
      if (problem) return problem;
      continue;
    }
    const dir = key.slice(0, Math.max(at - 1, 0));
    if (at > 0 && (key[at - 1] !== '/' || !(await workspace(dir)))) return `${key}: ${dir} is not a declared workspace`;
    if (!MODULE_PATH.test(key.slice(at))) return `${key} is not a dependency path`;
    if (!Object.hasOwn(pb, key)) continue;
    const problem = moduleEntryProblem(key, pa[key], pb[key]);
    if (problem) return `${key}: ${problem}`;
  }
  return null;
}

// Cargo.lock: only [[package]] changes. A new or changed package comes from crates.io with its checksum, or is a
// workspace member (no source) that the base has without a source, changed only in version and dependencies.
export function cargoLockProblem(before: string, after: string): string | null {
  const [a, b] = [parseCargo(before), parseCargo(after)];
  if (!same(without(a, ['package']), without(b, ['package']))) return 'fields outside [[package]] changed';
  const pkgs = (doc: Obj) => (Array.isArray(doc.package) ? doc.package : []);
  const old = new Set(pkgs(a).map((p) => JSON.stringify(p)));
  const local = pkgs(a).filter((p): p is Obj => isObj(p) && !Object.hasOwn(p, 'source'));
  const fixed = (p: Obj) => without(p, ['version', 'dependencies']);
  for (const p of pkgs(b)) {
    if (old.has(JSON.stringify(p))) continue;
    if (!isObj(p)) return 'a [[package]] is not a table';
    const label = `${String(p.name)} ${String(p.version)}`;
    const extra = Object.keys(p).filter((k) => !CARGO_LOCK_FIELDS.has(k));
    if (extra.length) return `${label} has ${extra.join(', ')}`;
    if (!Object.hasOwn(p, 'source')) {
      if (Object.hasOwn(p, 'checksum')) return `${label} has a checksum but no source`;
      if (!local.some((q) => same(fixed(q), fixed(p)))) return `${label} has no source and is not a workspace member in the base`;
    } else if (p.source !== CRATES_IO) return `${label} source ${String(p.source)} is not crates.io`;
    else if (typeof p.checksum !== 'string' || !/^[0-9a-f]{64}$/.test(p.checksum)) return `${label} checksum is not 64 hex digits`;
  }
  return null;
}

async function fileProblem(f: PrFile, read: Reader): Promise<string | null> {
  let before: string;
  let after: string;
  try {
    [before, after] = [await read(f.path, 'base'), await read(f.path, 'head')];
  } catch (e) {
    return `could not read (${(e as Error).message})`;
  }
  try {
    if (!isManifest(f.path)) return f.path === 'Cargo.lock' ? cargoLockProblem(before, after) : await npmLockProblem(before, after, read);
    const problem = manifestProblem(f.path, before, after);
    return problem || !f.path.includes('/') ? problem : await workspaceProblem(f.path, read);
  } catch (e) {
    return `does not parse: ${(e as Error).message}`;
  }
}

// Null when the PR changes no manifest and no root lockfile. Content is read only for those files.
export async function depChange(files: PrFile[], read: Reader): Promise<DepChange | null> {
  const manifests = files.filter((f) => isManifest(f.path));
  const locks = files.filter((f) => ROOT_LOCKFILES.includes(f.path));
  if (!manifests.length && !locks.length) return null;
  const problems: string[] = [];
  const vendored = files.filter((f) => f.status !== 'removed' && VENDORED.test(pathKey(f.path))).map((f) => f.path);
  if (vendored.length) problems.push(`tarballs or node_modules files added or changed: ${vendored.slice(0, 3).join(', ')}`);
  for (const f of [...manifests, ...locks]) {
    if (!MANIFESTS.includes(base(f.path)) && !ROOT_LOCKFILES.includes(f.path)) {
      problems.push(`${f.path}: name differs in case from ${MANIFESTS.join(' or ')}`);
    } else if (f.status !== 'modified') {
      problems.push(`${f.path} is ${f.status ?? 'changed'}`); // added, removed, renamed or mode-changed
    } else {
      const problem = await fileProblem(f, read);
      if (problem) problems.push(`${f.path}: ${problem}`);
    }
  }
  if (problems.length) return { exempt: [], reason: `not dependency-only: ${problems.slice(0, 3).join('; ')}` };
  return { exempt: [...manifests, ...locks].map((f) => f.path), reason: DEP_ONLY };
}
