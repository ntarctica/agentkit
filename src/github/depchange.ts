// Dependency-only changes. pr-policy only decides whether a PR changes nothing but dependencies: the required
// `gate` check runs the dependency audit (allowlist, advisories, release age) on every PR that changes them, and
// judges the dependencies themselves. A manifest change is dependency-only when base and head parse and are deeply
// equal without their dependency tables, and every new or changed spec in those tables is a registry spec.
// depChange() never throws: a read or parse failure is a reason, and nothing is exempt.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parseToml } from '../core/toml.ts';
import type { Client } from './api.ts';
import type { PrFile } from './policy.ts';

export interface DepChange {
  exempt: string[]; // manifests and root lockfiles that do not count as high-risk paths
  reason: string;
}

export const DEP_ONLY = 'dependency-only change; the audit in gate judges it';
// The audit reads only these; a nested lockfile is in ALWAYS_HIGH.
export const ROOT_LOCKFILES = ['package-lock.json', 'Cargo.lock'];
const NPM_TABLES = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
const CARGO_TABLES = ['dependencies', 'dev-dependencies', 'build-dependencies'];
// Keys of a Cargo dependency table that keep it on crates.io; git, path, registry, registry-index, package and
// anything else do not.
const CARGO_KEYS = new Set(['version', 'features', 'optional', 'default-features', 'default_features', 'workspace']);
// npm reads a spec as a registry spec only when it is a semver range or a dist-tag; anything else can be a URL,
// git, a path or a local tarball (`evil.tgz`). Ranges follow the node-semver grammar: `||` sets of hyphen ranges
// or space-separated comparators over partial versions with x-ranges. Dist-tags here: a letter, then letters,
// digits and hyphens, which leaves no room for a tarball extension.
const XR = '(?:[xX*]|0|[1-9]\\d*)';
const IDS = '[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*';
const PARTIAL = `v?${XR}(?:\\.${XR}(?:\\.${XR}(?:-${IDS})?(?:\\+${IDS})?)?)?`;
const COMPARATOR = new RegExp(`^(?:[~^]|[<>]=?|=)?${PARTIAL}$`);
const HYPHEN = new RegExp(`^=?${PARTIAL} - =?${PARTIAL}$`);
const DIST_TAG = /^[a-z][a-z0-9-]*$/i;
// A lockfile can point a dependency at a tarball committed in the same PR.
const TARBALL = /\.(?:tgz|tar\.gz|tar)$/i;
const NPM_REGISTRY = 'https://registry.npmjs.org/';
const CRATES_IO = ['registry+https://github.com/rust-lang/crates.io-index', 'sparse+https://index.crates.io/'];

function npmRegistrySpec(spec: string): boolean {
  if (DIST_TAG.test(spec)) return true;
  return spec.split('||').every((part) => {
    const range = part.trim().replace(/\s+/g, ' ');
    if (range === '' || HYPHEN.test(range)) return true;
    // `>= 1.2` is one comparator: close the gap after an operator before splitting on spaces.
    return range
      .replace(/([~^<>=]) /g, '$1')
      .split(' ')
      .every((c) => COMPARATOR.test(c));
  });
}

type Side = 'base' | 'head';
export type Reader = (path: string, side: Side) => Promise<string>;
type Obj = Record<string, unknown>;

const base = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const MANIFESTS = ['package.json', 'Cargo.toml'];
// Names match whatever their case: a case-insensitive file system reads `Package.json` as `package.json`.
export const isManifest = (path: string) => MANIFESTS.some((m) => m.toLowerCase() === base(path).toLowerCase());
const isLockfile = (path: string) => ROOT_LOCKFILES.some((l) => l.toLowerCase() === base(path).toLowerCase());
// Manifests at any depth, and lockfiles other than the root ones the audit reads: high risk unless exempt.
export const dependencyFile = (path: string) => isManifest(path) || (isLockfile(path) && !ROOT_LOCKFILES.includes(path));
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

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
function npmTables(doc: Obj): Map<string, unknown> {
  const out = new Map<string, unknown>();
  for (const t of NPM_TABLES) {
    if (Object.hasOwn(doc, t)) out.set(t, doc[t]);
    delete doc[t];
  }
  return out;
}

function cargoTables(doc: Obj): Map<string, unknown> {
  const out = new Map<string, unknown>();
  const take = (o: Obj, key: string, label: string) => {
    if (Object.hasOwn(o, key)) out.set(label, o[key]);
    delete o[key];
  };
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
  if (!cargo) return typeof spec === 'string' && npmRegistrySpec(spec);
  if (typeof spec === 'string') return true;
  return isObj(spec) && Object.keys(spec).every((k) => CARGO_KEYS.has(k));
}

// Key order counts outside the dependency tables: `exports` and `imports` conditions match in order.
function otherChange(a: Obj, b: Obj): string | null {
  if (JSON.stringify(a) === JSON.stringify(b)) return null;
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(
    (k) => !Object.hasOwn(a, k) || !Object.hasOwn(b, k) || JSON.stringify(a[k]) !== JSON.stringify(b[k]),
  );
  return keys.length ? `${keys.slice(0, 5).join(', ')} changed` : 'key order changed';
}

// Why a manifest change is not dependency-only, or null when it is.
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
  const [ta, tb] = cargo ? [cargoTables(a), cargoTables(b)] : [npmTables(a), npmTables(b)];
  const other = otherChange(a, b);
  if (other) return other;
  for (const [label, table] of tb) {
    if (!isObj(table)) return `${label} is not a table`;
    const old = ta.get(label);
    const prev = isObj(old) ? old : {};
    for (const [name, spec] of Object.entries(table)) {
      if (Object.hasOwn(prev, name) && same(prev[name], spec)) continue;
      if (!registrySpec(cargo, spec)) return `${label}.${name} is not a registry spec`;
    }
  }
  return null;
}

// npm: every new or changed `packages` entry other than the root project resolves to the npm registry. A local
// folder entry (no node_modules/ in its key) may change but not appear.
function npmLockProblem(before: string, after: string): string | null {
  const a = parseJson(before).packages;
  const b = parseJson(after).packages;
  if (!isObj(b)) return 'has no packages (lockfileVersion 2 or 3 required)';
  const prev = isObj(a) ? a : {};
  for (const [key, entry] of Object.entries(b)) {
    if (key === '' || (Object.hasOwn(prev, key) && same(prev[key], entry))) continue;
    if (!isObj(entry)) return `${key} is not an object`;
    const resolved = entry.resolved;
    if (!/(^|\/)node_modules\//.test(key)) {
      if (!Object.hasOwn(prev, key) || resolved !== undefined || entry.link !== undefined) return `${key} is a new or linked local entry`;
    } else if (typeof resolved !== 'string' || !resolved.startsWith(NPM_REGISTRY)) {
      return `${key} does not resolve to ${NPM_REGISTRY}`;
    }
  }
  return null;
}

// Cargo: every new or changed package comes from crates.io; one without a source (a workspace member) must
// already exist by name.
function cargoLockProblem(before: string, after: string): string | null {
  const pkgs = (doc: Obj) => (Array.isArray(doc.package) ? doc.package.filter(isObj) : []);
  const a = pkgs(parseCargo(before));
  const old = new Set(a.map((p) => JSON.stringify(p)));
  const names = new Set(a.map((p) => p.name));
  for (const p of pkgs(parseCargo(after))) {
    if (old.has(JSON.stringify(p))) continue;
    if (p.source === undefined) {
      if (!names.has(p.name)) return `${String(p.name)} is new and has no source`;
    } else if (!CRATES_IO.includes(String(p.source))) return `${String(p.name)} comes from ${String(p.source)}`;
  }
  return null;
}

// Workspace globs as the audit expands them: `*` and `?` within one path segment.
const segment = (glob: string) =>
  new RegExp(
    `^${glob
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '[^/]*')
      .replace(/\?/g, '[^/]')}$`,
  );
const segments = (p: string) => p.split('/').filter((s) => s && s !== '.');
function dirMatches(dir: string, glob: string): boolean {
  const d = segments(dir);
  const g = segments(glob);
  return d.length === g.length && g.every((seg, i) => segment(seg).test(d[i]));
}
const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

// The audit reads a nested manifest only as a workspace member of the root manifest at head.
async function workspaceProblem(path: string, read: Reader): Promise<string | null> {
  const dir = path.slice(0, path.lastIndexOf('/'));
  const npm = base(path) === 'package.json';
  const root = npm ? 'package.json' : 'Cargo.toml';
  let listed: boolean;
  try {
    if (npm) {
      const ws = parseJson(await read(root, 'head')).workspaces;
      const globs = strings(isObj(ws) ? ws.packages : ws);
      const negated = globs.filter((g) => g.startsWith('!')).map((g) => g.slice(1));
      listed = globs.some((g) => !g.startsWith('!') && dirMatches(dir, g)) && !negated.some((g) => dirMatches(dir, g));
    } else {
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

async function fileProblem(f: PrFile, read: Reader): Promise<string | null> {
  try {
    const [before, after] = [await read(f.path, 'base'), await read(f.path, 'head')];
    try {
      if (isManifest(f.path)) {
        const problem = manifestProblem(f.path, before, after);
        return problem || !f.path.includes('/') ? problem : await workspaceProblem(f.path, read);
      }
      return f.path === 'Cargo.lock' ? cargoLockProblem(before, after) : npmLockProblem(before, after);
    } catch (e) {
      return `does not parse: ${(e as Error).message}`;
    }
  } catch (e) {
    return `could not read (${(e as Error).message})`;
  }
}

// Null when the PR changes no manifest and no root lockfile. Content is read only for those files.
export async function depChange(files: PrFile[], read: Reader): Promise<DepChange | null> {
  const manifests = files.filter((f) => isManifest(f.path));
  const locks = files.filter((f) => ROOT_LOCKFILES.includes(f.path));
  if (!manifests.length && !locks.length) return null;
  const problems: string[] = [];
  if (locks.length) {
    const tarballs = files.filter((f) => f.status !== 'removed' && TARBALL.test(f.path)).map((f) => f.path);
    if (tarballs.length) problems.push(`tarballs added or changed: ${tarballs.slice(0, 3).join(', ')}`);
  }
  for (const f of [...manifests, ...locks]) {
    if (!MANIFESTS.includes(base(f.path)) && !ROOT_LOCKFILES.includes(f.path)) {
      problems.push(`${f.path}: name differs in case from ${MANIFESTS.join(' or ')}`);
      continue;
    }
    // Added, removed, renamed or mode-changed: never exempt.
    if (f.status !== 'modified') {
      problems.push(`${f.path} is ${f.status ?? 'changed'}`);
      continue;
    }
    const problem = await fileProblem(f, read);
    if (problem) problems.push(`${f.path}: ${problem}`);
  }
  if (problems.length) return { exempt: [], reason: `not dependency-only: ${problems.slice(0, 3).join('; ')}` };
  return { exempt: [...manifests, ...locks].map((f) => f.path), reason: DEP_ONLY };
}

// pr-policy and pr status: content from the contents API at the merge base and head of the pull.
export async function remoteDepChange(
  gh: Client,
  owner: string,
  name: string,
  pr: { base: { sha: string }; head: { sha: string } },
  files: PrFile[],
): Promise<DepChange | null> {
  const repo = `/repos/${owner}/${name}`;
  let mergeBase: Promise<string> | undefined;
  const sha = async (side: Side) => {
    if (side === 'head') return pr.head.sha;
    mergeBase ??= gh
      .request<{ merge_base_commit?: { sha?: string } }>('GET', `${repo}/compare/${pr.base.sha}...${pr.head.sha}`)
      .then(({ data }) => {
        const s = data?.merge_base_commit?.sha;
        if (!s) throw new Error('GitHub returned no merge base');
        return s;
      });
    return mergeBase;
  };
  const decode = (data: { encoding?: string; content?: string } | null) => {
    if (data?.encoding !== 'base64' || typeof data.content !== 'string') throw new Error('GitHub returned no file content');
    return Buffer.from(data.content, 'base64').toString('utf8');
  };
  const blob = async (id: string) =>
    decode((await gh.request<{ encoding?: string; content?: string }>('GET', `${repo}/git/blobs/${id}`)).data);
  // The contents API returns no content over 1 MB and fails over 100 MB; the git blobs API reads both.
  const read: Reader = async (path, side) => {
    const ref = await sha(side);
    try {
      const { data } = await gh.request<{ encoding?: string; content?: string; sha?: string }>(
        'GET',
        `${repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${ref}`,
      );
      if (data?.encoding === 'none' && typeof data.sha === 'string') return await blob(data.sha);
      return decode(data);
    } catch (e) {
      // Only root files have their blob in the root tree; lockfiles the audit reads are all at the root.
      if (path.includes('/')) throw e;
      const { data } = await gh.request<{ tree?: Array<{ path?: string; type?: string; sha?: string }> }>(
        'GET',
        `${repo}/git/trees/${ref}`,
      );
      const id = data?.tree?.find((t) => t.path === path && t.type === 'blob')?.sha;
      if (!id) throw e;
      return blob(id).catch(() => {
        throw e;
      });
    }
  };
  try {
    return await depChange(files, read);
  } catch (e) {
    return { exempt: [], reason: `not dependency-only: ${(e as Error).message}` };
  }
}

const execFileP = promisify(execFile);
const git = async (dir: string, args: string[]) => (await execFileP('git', ['-C', dir, ...args], { maxBuffer: 64 * 1024 * 1024 })).stdout;
const STATUS: Record<string, string> = { A: 'added', D: 'removed', M: 'modified' };

// pr create: the same decision from local git, between the merge base with `baseRef` and HEAD.
export async function localDepChange(dir: string, baseRef: string, files: PrFile[]): Promise<DepChange | null> {
  try {
    const mergeBase = (await git(dir, ['merge-base', baseRef, 'HEAD'])).trim();
    const status = new Map<string, string>();
    for (const line of (await git(dir, ['diff', '--name-status', '--no-renames', `${mergeBase}..HEAD`])).split('\n')) {
      const [s, path] = line.split('\t');
      if (path) status.set(path, STATUS[s] ?? s);
    }
    const withStatus = files.map((f) => ({ ...f, status: status.get(f.path) }));
    return await depChange(withStatus, (path, side) => git(dir, ['show', `${side === 'base' ? mergeBase : 'HEAD'}:${path}`]));
  } catch (e) {
    return { exempt: [], reason: `not dependency-only: ${(e as Error).message}` };
  }
}
