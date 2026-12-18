// Managed by agentkit. Do not edit.
// npm: package.json and package-lock.json checks and lockfile packages. Registry lookups are in npmreg.ts.
import { existsSync } from 'node:fs';
import { join, posix, relative, sep } from 'node:path';
import type { CheckResult, Locked } from './common.ts';
import { expand, inside, readJson } from './common.ts';
import type { Manifest } from './npm.ts';
import { FIELDS, isRegistrySpec, names, specAllowed, TARBALL } from './npm.ts';

export type RootManifest = Manifest & { workspaces?: string[] | { packages?: string[] } };

// Workspace packages declared by the root manifest: directory relative to root, and its manifest.
export function workspaces(root: string, pkg: RootManifest): Array<{ dir: string; manifest: Manifest }> {
  const patterns = Array.isArray(pkg.workspaces) ? pkg.workspaces : (pkg.workspaces?.packages ?? []);
  const out: Array<{ dir: string; manifest: Manifest }> = [];
  for (const pattern of patterns) {
    for (const abs of expand(root, String(pattern))) {
      const dir = relative(root, abs).split(sep).join('/');
      const manifest = inside(root, abs) ? readJson<Manifest>(join(abs, 'package.json'), root) : null;
      if (manifest !== null && !out.some((w) => w.dir === dir)) out.push({ dir, manifest });
    }
  }
  return out;
}

// The entry a package in `dir` loads for `dep`: the nearest node_modules on the way up to the root, as in Node.
function resolveEntry(packages: Record<string, LockEntry>, dir: string, dep: string): LockEntry | undefined {
  for (let d = dir; d !== ''; d = d.includes('/') ? d.slice(0, d.lastIndexOf('/')) : '') {
    const e = packages[`${d}/${NM}${dep}`];
    if (e !== undefined) return e;
  }
  return packages[`${NM}${dep}`];
}

// Registry packages declared directly, by real name: every dependency field of the root manifest, its
// workspaces and the local packages they declare with file: or link: directories. A declaration whose lock
// entry is a link or a local file: entry (both validated by check) is a sibling or local package and is
// skipped; whatever else it resolves to is installed from the registry, whatever spec declared it.
export function declared(root: string): string[] {
  const pkg = readJson<RootManifest>(join(root, 'package.json'), root);
  if (pkg === null) return [];
  const packages = readJson<Lockfile>(join(root, 'package-lock.json'), root)?.packages ?? {};
  const manifests = [{ dir: '', manifest: pkg as Manifest }, ...workspaces(root, pkg)];
  const all = [...manifests];
  for (const dir of localDirs(root, manifests).keys()) {
    if (all.some((m) => m.dir === dir)) continue;
    const m = readJson<Manifest>(join(root, dir, 'package.json'), root);
    if (m !== null) all.push({ dir, manifest: m });
  }
  const out = new Set<string>();
  for (const { dir, manifest } of all) {
    for (const f of FIELDS) {
      for (const dep of Object.keys(manifest[f] ?? {})) {
        const e = resolveEntry(packages, dir, dep);
        if (e === undefined || e.link || isLocal(e)) continue;
        out.add(e.name ?? dep);
      }
    }
  }
  return [...out].sort();
}

// Root dependency fields of package.json that differ from the lockfile's root entry. Null: no lockfile.
function stale(pkg: Manifest, lock: Lockfile | null): string[] | null {
  const lockRoot = lock?.packages?.[''];
  if (!lockRoot) return null;
  const out = new Set<string>();
  for (const f of FIELDS) {
    const a = pkg[f] ?? {};
    const b = lockRoot[f] ?? {};
    for (const n of new Set([...Object.keys(a), ...Object.keys(b)])) if (a[n] !== b[n]) out.add(n);
  }
  return [...out].sort();
}

// False when a bare `npm install` would rewrite package-lock.json: no lockfile while dependencies are declared,
// or a root dependency that differs from the lockfile.
export function lockInSync(root: string): boolean {
  let pkg: Manifest | null;
  let lock: Lockfile | null;
  try {
    pkg = readJson<Manifest>(join(root, 'package.json'), root);
    lock = readJson<Lockfile>(join(root, 'package-lock.json'), root);
  } catch {
    return false;
  }
  if (pkg === null) return true;
  const diff = stale(pkg, lock);
  if (diff === null) return names(pkg).length === 0;
  return diff.length === 0;
}

export function check(root: string): CheckResult {
  const pkg = readJson<RootManifest>(join(root, 'package.json'), root);
  if (pkg === null) return { errors: [], manifest: false };
  const errors: string[] = [];
  // npm installs from npm-shrinkwrap.json in preference to package-lock.json; only the latter is verified.
  if (existsSync(join(root, 'npm-shrinkwrap.json'))) errors.push('npm-shrinkwrap.json is not supported; use package-lock.json');
  for (const f of FIELDS) {
    for (const [name, spec] of Object.entries(pkg[f] ?? {})) {
      if (!specAllowed(root, spec)) errors.push(`${name} (${f}): "${spec}" is not a registry package`);
    }
  }

  const members = workspaces(root, pkg);
  const declared = names(pkg).length > 0 || members.some((m) => names(m.manifest).length > 0);
  const lock = readJson<Lockfile>(join(root, 'package-lock.json'), root);
  if (lock === null) {
    if (declared) errors.push('package-lock.json missing; run `npm install` and commit it');
  } else if (!lock.packages?.['']) {
    errors.push('package-lock.json: lockfileVersion 2 or 3 required; run `npm install` with npm 7 or later');
  } else {
    const diff = stale(pkg, lock) ?? [];
    if (diff.length) errors.push(`package-lock.json out of sync with package.json: ${diff.join(', ')}; run \`npm install\``);
    for (const e of lockEntries(lock)) errors.push(...entryErrors(root, e));
    errors.push(...swapped(lock.packages, [{ dir: '', manifest: pkg }, ...members]));
    errors.push(...undeclaredFiles(lock.packages, [{ dir: '', manifest: pkg }, ...members]));
    errors.push(...linkErrors(root, lock.packages, [{ dir: '', manifest: pkg }, ...members]));
    for (const [key, e] of Object.entries(lock.packages)) {
      if (e.link && (typeof e.resolved !== 'string' || !inside(root, e.resolved))) {
        errors.push(`package-lock.json ${key}: link target ${JSON.stringify(e.resolved)} is outside the repository`);
      }
    }
  }
  return { errors, manifest: true };
}

// ---- lockfile entries ----

interface LockEntry {
  name?: string;
  version?: string;
  link?: boolean;
  resolved?: string;
  integrity?: string;
  inBundle?: boolean;
  bundleDependencies?: string[] | boolean;
  hasInstallScript?: boolean;
}
export type Lockfile = { packages?: Record<string, LockEntry & Manifest> };

// Fixed, not configurable: AGENTKIT_NPM_REGISTRY redirects audit lookups, never what a lockfile may resolve to.
const REGISTRY = 'https://registry.npmjs.org';
// npm's URL-safe name set. A name becomes a URL path; `\` or a `.`/`..` segment would make the URL and the
// name that OSV and the registry are asked about disagree.
const NAME = /^(?:@([A-Za-z0-9._~-]+)\/)?([A-Za-z0-9._~-]+)$/;
const validName = (name: string) => {
  const m = NAME.exec(name);
  return m !== null && [m[1], m[2]].every((seg) => seg !== '.' && seg !== '..');
};
// semver.org 2.0.0, strict: no leading zeros, no `v` prefix.
const NUM = '(?:0|[1-9]\\d*)';
const PRE = `(?:${NUM}|\\d*[A-Za-z-][0-9A-Za-z-]*)`;
const SEMVER = new RegExp(`^${NUM}\\.${NUM}\\.${NUM}(?:-${PRE}(?:\\.${PRE})*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`);

export const tarballUrl = (name: string, version: string) =>
  `${REGISTRY}/${name}/-/${name.slice(name.lastIndexOf('/') + 1)}-${version}.tgz`;

// The integrity string when it is exactly one sha512 token with a 64-byte digest. npm accepts a match on any
// listed hash, so a second token (sha1, or another sha512) would let a forged tarball through.
const SHA512 = /^sha512-[A-Za-z0-9+/]{86}==$/;
export const sha512 = (sri: string | undefined) => (sri !== undefined && SHA512.test(sri) ? sri : undefined);

const NM = 'node_modules/';

// Keys are parsed by path segment: "node_modules/@xnode_modules/foo" installs @xnode_modules/foo, not foo.
const segs = (key: string) => key.split('/');
const lastNm = (parts: string[]) => parts.lastIndexOf('node_modules');
export const isInstalledKey = (key: string) => segs(key).includes('node_modules');

// The package name installed at `key`: the segment after the last node_modules segment, two when scoped.
export function installName(key: string): string {
  const parts = segs(key);
  const i = lastNm(parts);
  if (i < 0) return key;
  const first = parts[i + 1] ?? '';
  return first.startsWith('@') ? `${first}/${parts[i + 2] ?? ''}` : first;
}

// The directory that holds the first node_modules segment of `key` ('' for the root).
export function nmPrefix(key: string): string {
  const parts = segs(key);
  return parts.slice(0, parts.indexOf('node_modules')).join('/');
}

// Key of the package whose node_modules holds `key`; null when `key` sits in the root's or a workspace's node_modules.
function parentKey(key: string): string | null {
  const parts = segs(key);
  const i = lastNm(parts);
  if (i <= 0) return null;
  const parent = parts.slice(0, i).join('/');
  return isInstalledKey(parent) ? parent : null;
}

// inBundle is trusted only for an entry nested in another package, without its own resolved, whose nearest
// non-bundled ancestor lists it (or its bundled parent) in bundleDependencies. npm decides by that list and
// ignores inBundle: an entry the list does not name is downloaded. Returns that ancestor's key and the install
// name it lists; the audit checks the same claim against the ancestor's registry document.
function bundlerOf(packages: Record<string, LockEntry>, key: string, entry: LockEntry): { key: string; child: string } | null {
  if (!entry.inBundle || entry.resolved !== undefined) return null;
  let child = key;
  for (let parent = parentKey(key); parent !== null; child = parent, parent = parentKey(parent)) {
    const p = packages[parent];
    if (p === undefined) return null;
    if (p.inBundle) continue;
    const listed = p.bundleDependencies;
    const name = installName(child);
    if (listed === true || (Array.isArray(listed) && listed.includes(name))) return { key: parent, child: name };
    return null;
  }
  return null;
}

interface Installed {
  key: string;
  name: string;
  entry: LockEntry & Manifest;
  bundled: boolean;
  bundler: { key: string; child: string } | null;
}

// Installed entries: everything under node_modules/ except links. The root and workspace directories have no
// node_modules/ in their key. An aliased entry (npm:real@range) carries the real package name in `name`.
function lockEntries(lock: Lockfile | null): Installed[] {
  const packages = lock?.packages ?? {};
  const out: Installed[] = [];
  for (const [key, entry] of Object.entries(packages)) {
    if (!isInstalledKey(key) || entry.link) continue;
    const bundler = bundlerOf(packages, key, entry);
    out.push({ key, name: entry.name ?? installName(key), entry, bundled: bundler !== null, bundler });
  }
  return out;
}

// A dependency declared with a registry spec must resolve to an entry of that name. npm resolves from the
// declaring package's node_modules, then the root's. Aliases further down the tree stay allowed.
function swapped(packages: Record<string, LockEntry>, manifests: Array<{ dir: string; manifest: Manifest }>): string[] {
  const errors: string[] = [];
  for (const { dir, manifest } of manifests) {
    for (const f of FIELDS) {
      for (const [dep, spec] of Object.entries(manifest[f] ?? {})) {
        if (!isRegistrySpec(spec)) continue;
        const own = `${dir ? `${dir}/` : ''}${NM}${dep}`;
        const key = packages[own] ? own : `${NM}${dep}`;
        const entry = packages[key];
        if (entry && !entry.link && entry.name !== undefined && entry.name !== dep) {
          errors.push(`package-lock.json ${key}: ${dep} (${dir || 'root'} ${f}) resolves to "${entry.name}"`);
        }
      }
    }
  }
  return errors;
}

const isLocal = (e: LockEntry) => e.resolved?.startsWith('file:') === true;

// Directories whose packages may be linked or own a node_modules: declared workspaces, and local packages
// that a root or workspace manifest declares with a file: or link: spec to a directory. Value: package name.
function localDirs(root: string, manifests: Array<{ dir: string; manifest: Manifest }>): Map<string, string | undefined> {
  const out = new Map<string, string | undefined>();
  for (const { dir, manifest } of manifests.slice(1)) out.set(dir, (manifest as { name?: string }).name);
  for (const { dir, manifest } of manifests) {
    for (const f of FILE_DEP_FIELDS) {
      for (const spec of Object.values(manifest[f] ?? {})) {
        const m = /^(?:file|link):(.*)$/.exec(String(spec));
        if (m === null || TARBALL.test(String(spec))) continue;
        const target = repoPath(posix.join(dir || '.', m[1]));
        if (!inside(root, target)) continue;
        const pkg = readJson<{ name?: string }>(join(root, target, 'package.json'), root);
        out.set(target, pkg?.name);
      }
    }
  }
  return out;
}

// npm reads a link entry's resolved as a path, so a URL-looking value can normalise into committed code. A link
// must target exactly a declared local directory, under that package's name. node_modules may sit only under the
// root, a workspace or a declared local package.
function linkErrors(root: string, packages: Record<string, LockEntry>, manifests: Array<{ dir: string; manifest: Manifest }>): string[] {
  const dirs = localDirs(root, manifests);
  const errors: string[] = [];
  for (const [key, e] of Object.entries(packages)) {
    if (isInstalledKey(key)) {
      const prefix = nmPrefix(key);
      if (prefix !== '' && !dirs.has(prefix)) {
        errors.push(`package-lock.json ${key}: node_modules outside the root, a workspace or a declared local package`);
        continue;
      }
    }
    if (!e.link) continue;
    const target = typeof e.resolved === 'string' ? repoPath(e.resolved) : '';
    if (typeof e.resolved !== 'string' || !dirs.has(target)) {
      errors.push(`package-lock.json ${key}: link target ${JSON.stringify(e.resolved)} is not a declared workspace or local package`);
      continue;
    }
    const want = dirs.get(target);
    const name = installName(key);
    if (name !== want) errors.push(`package-lock.json ${key}: link name ${name} is not the package name ${want ?? '(none)'}`);
  }
  return errors;
}

const FILE_DEP_FIELDS = ['dependencies', 'optionalDependencies', 'devDependencies', 'peerDependencies'] as const;
const repoPath = (p: string) => posix.normalize(p.replace(/\\/g, '/')).replace(/^\.\//, '');

// npm installs a file: entry from the committed path whatever range package.json gives, and the audit skips
// local entries. So a file: entry is allowed only where a root or workspace manifest declares that dependency
// with a file: spec naming the same path, or where an allowed local package declares it the same way.
function undeclaredFiles(packages: Record<string, LockEntry & Manifest>, manifests: Array<{ dir: string; manifest: Manifest }>): string[] {
  const allowed = new Set<string>();
  const match = (keys: string[], want: string[]) => {
    let added = false;
    for (const k of keys) {
      const e = packages[k];
      if (e && !e.link && isLocal(e) && !allowed.has(k) && want.includes(repoPath(String(e.resolved).slice(5)))) {
        allowed.add(k);
        added = true;
      }
    }
    return added;
  };
  for (const { dir, manifest } of manifests) {
    for (const f of FILE_DEP_FIELDS) {
      for (const [dep, spec] of Object.entries(manifest[f] ?? {})) {
        if (!String(spec).startsWith('file:')) continue;
        match([`${dir ? `${dir}/` : ''}${NM}${dep}`, `${NM}${dep}`], [repoPath(posix.join(dir || '.', String(spec).slice(5)))]);
      }
    }
  }
  for (let grew = true; grew; ) {
    grew = false;
    for (const k of [...allowed]) {
      const e = packages[k];
      const from = posix.dirname(repoPath(String(e.resolved).slice(5)));
      for (const [dep, spec] of Object.entries({ ...(e.dependencies ?? {}), ...(e.optionalDependencies ?? {}) })) {
        if (!String(spec).startsWith('file:')) continue;
        const path = String(spec).slice(5);
        grew = match([`${k}/${NM}${dep}`, `${NM}${dep}`], [repoPath(path), repoPath(posix.join(from, path))]) || grew;
      }
    }
  }
  return Object.entries(packages)
    .filter(([k, e]) => isInstalledKey(k) && !e.link && isLocal(e) && !allowed.has(k))
    .map(([k, e]) => `package-lock.json ${k}: resolved "${e.resolved}" is not declared as a file: dependency in package.json`);
}

function entryErrors(root: string, { key, name, entry: e, bundled }: Installed): string[] {
  const where = `package-lock.json ${key}`;
  if (!validName(name)) return [`${where}: invalid package name ${JSON.stringify(name)}`];
  if (!e.version) return [`${where} (${name}): no version`];
  if (!SEMVER.test(e.version)) return [`${where} (${name}): version ${JSON.stringify(e.version)} is not strict semver`];
  const errors: string[] = [];
  const id = `${name}@${e.version}`;
  if (e.resolved !== undefined) {
    if (isLocal(e)) {
      if (!inside(root, e.resolved.slice('file:'.length)))
        errors.push(`${where} (${id}): resolved "${e.resolved}" is outside the repository`);
    } else if (e.resolved !== tarballUrl(name, e.version)) {
      errors.push(`${where} (${id}): resolved "${e.resolved}" is not the registry tarball ${tarballUrl(name, e.version)}`);
    }
  }
  if (!isLocal(e) && !bundled) {
    if (!e.integrity) errors.push(`${where} (${id}): no integrity; run \`npm install\``);
    else if (!sha512(e.integrity)) errors.push(`${where} (${id}): integrity "${e.integrity}" is not exactly one sha512 digest`);
  }
  return errors;
}

// Registry packages in a lockfile, by real name, one per entry: entries that share a name, version and digest
// are kept apart, because each is verified against the registry. Entries resolved from file: paths are local and
// skipped; check() rejects every other non-registry source before audit runs.
export function lockedFrom(lock: Lockfile | null): Locked[] {
  const packages = lock?.packages ?? {};
  const out: Locked[] = [];
  for (const { key, name, entry, bundled, bundler } of lockEntries(lock)) {
    if (!entry.version || isLocal(entry)) continue;
    const parent = bundler ? packages[bundler.key] : undefined;
    out.push({
      ecosystem: 'npm',
      name,
      version: entry.version,
      digest: sha512(entry.integrity),
      bundled,
      ...(bundler && parent
        ? { bundler: { name: parent.name ?? installName(bundler.key), version: String(parent.version), child: bundler.child } }
        : {}),
      deps: { ...(entry.dependencies ?? {}), ...(entry.optionalDependencies ?? {}) },
      key,
      raw: entry as Record<string, unknown>,
    });
  }
  return out;
}

export const locked = (root: string): Locked[] => lockedFrom(readJson<Lockfile>(join(root, 'package-lock.json'), root));

// The base lockfile's packages; null when the text is absent or not a lockfile.
export function lockedText(text: string | null): Locked[] | null {
  if (text === null) return null;
  try {
    return lockedFrom(JSON.parse(text) as Lockfile);
  } catch {
    return null;
  }
}
