// Managed by agentkit. Do not edit.
// npm: package.json and package-lock.json checks, lockfile packages, registry publish times and integrity.
import { existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import type { CheckResult, DepsConfig, Locked } from './common.ts';
import { CONFIG_REL, expand, fetchJson, inside, NotFound, pool, readCache, readJson, writeCache } from './common.ts';
import type { Manifest } from './npm.ts';
import { FIELDS, isRegistrySpec, names, specAllowed } from './npm.ts';

type RootManifest = Manifest & { workspaces?: string[] | { packages?: string[] } };

// Workspace packages declared by the root manifest: directory relative to root, and its manifest.
function workspaces(root: string, pkg: RootManifest): Array<{ dir: string; manifest: Manifest }> {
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

export function check(root: string, cfg: DepsConfig | null): CheckResult {
  const pkg = readJson<RootManifest>(join(root, 'package.json'), root);
  if (pkg === null) return { errors: [], manifest: false };
  if (cfg === null) {
    return { errors: [`${CONFIG_REL} missing; run \`node .agentkit/bin/deps.ts init\` and commit it`], manifest: true };
  }
  const errors: string[] = [];
  // npm installs from npm-shrinkwrap.json in preference to package-lock.json; only the latter is verified.
  if (existsSync(join(root, 'npm-shrinkwrap.json'))) errors.push('npm-shrinkwrap.json is not supported; use package-lock.json');
  const allow = new Set(cfg.npm.allow);
  for (const f of FIELDS) {
    for (const [name, spec] of Object.entries(pkg[f] ?? {})) {
      if (!allow.has(name)) errors.push(`${name} (${f}) is not in ${CONFIG_REL} npm.allow`);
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
    const lockRoot = lock.packages[''];
    const stale = new Set<string>();
    for (const f of FIELDS) {
      const a = pkg[f] ?? {};
      const b = lockRoot[f] ?? {};
      for (const n of new Set([...Object.keys(a), ...Object.keys(b)])) if (a[n] !== b[n]) stale.add(n);
    }
    if (stale.size) errors.push(`package-lock.json out of sync with package.json: ${[...stale].sort().join(', ')}; run \`npm install\``);
    for (const e of lockEntries(lock)) errors.push(...entryErrors(root, e));
    errors.push(...swapped(lock.packages, [{ dir: '', manifest: pkg }, ...members]));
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
}
type Lockfile = { packages?: Record<string, LockEntry & Manifest> };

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
const installName = (key: string) => key.slice(key.lastIndexOf(NM) + NM.length);

// Key of the package whose node_modules holds `key`; null when `key` sits in the root's or a workspace's node_modules.
function parentKey(key: string): string | null {
  const i = key.lastIndexOf(`/${NM}`);
  if (i < 0) return null;
  const parent = key.slice(0, i);
  return parent.startsWith(NM) || parent.includes(`/${NM}`) ? parent : null;
}

// inBundle is trusted only for an entry nested in another package, without its own resolved, whose nearest
// non-bundled ancestor lists it (or its bundled parent) in bundleDependencies. npm decides by that list and
// ignores inBundle: an entry the list does not name is downloaded.
function isBundled(packages: Record<string, LockEntry>, key: string, entry: LockEntry): boolean {
  if (!entry.inBundle || entry.resolved !== undefined) return false;
  let child = key;
  for (let parent = parentKey(key); parent !== null; child = parent, parent = parentKey(parent)) {
    const p = packages[parent];
    if (p === undefined) return false;
    if (p.inBundle) continue;
    const listed = p.bundleDependencies;
    if (listed === true) return true;
    return Array.isArray(listed) && listed.includes(installName(child));
  }
  return false;
}

interface Installed {
  key: string;
  name: string;
  entry: LockEntry;
  bundled: boolean;
}

// Installed entries: everything under node_modules/ except links. The root and workspace directories have no
// node_modules/ in their key. An aliased entry (npm:real@range) carries the real package name in `name`.
function lockEntries(lock: Lockfile | null): Installed[] {
  const packages = lock?.packages ?? {};
  const out: Installed[] = [];
  for (const [key, entry] of Object.entries(packages)) {
    if (!key.includes(NM) || entry.link) continue;
    out.push({ key, name: entry.name ?? installName(key), entry, bundled: isBundled(packages, key, entry) });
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

// Registry packages in the lockfile, by real name. Entries resolved from file: paths are local and skipped;
// check() rejects every other non-registry source before audit runs.
export function locked(root: string): Locked[] {
  const lock = readJson<Lockfile>(join(root, 'package-lock.json'), root);
  const seen = new Map<string, Locked>();
  for (const { name, entry, bundled } of lockEntries(lock)) {
    if (!entry.version || isLocal(entry)) continue;
    const digest = sha512(entry.integrity);
    seen.set(`${name}@${entry.version} ${digest} ${bundled}`, {
      ecosystem: 'npm',
      name,
      version: entry.version,
      digest,
      bundled,
    });
  }
  return [...seen.values()];
}

export interface RegistryInfo {
  times: Map<string, string>; // name@version -> ISO publish time
  integrity: Map<string, string>; // name@version -> sha512 SRI of the published tarball
}

// From the registry's package document. Both are immutable per version, so cached entries never expire.
// A name is refetched while any of its locked versions lacks either value.
export async function registryInfo(root: string, pkgs: Locked[]): Promise<RegistryInfo> {
  const base = (process.env.AGENTKIT_NPM_REGISTRY ?? REGISTRY).replace(/\/$/, '');
  const times = readCache(root, 'npm-times.json');
  const integrity = readCache(root, 'npm-integrity.json');
  const has = (id: string) => times[id] && integrity[id];
  // Bundled packages ship inside their parent's tarball: nothing to look up.
  const missing = [...new Set(pkgs.filter((p) => !p.bundled && !has(`${p.name}@${p.version}`)).map((p) => p.name))];
  await pool(missing, 8, async (name) => {
    let doc: { time?: Record<string, string>; versions?: Record<string, { dist?: { integrity?: string } }> };
    try {
      doc = (await fetchJson(`${base}/${name.replaceAll('/', '%2f')}`)) as typeof doc;
    } catch (e) {
      if (e instanceof NotFound) return;
      throw e;
    }
    for (const [v, t] of Object.entries(doc.time ?? {})) if (v !== 'created' && v !== 'modified') times[`${name}@${v}`] = t;
    for (const [v, meta] of Object.entries(doc.versions ?? {})) {
      const d = sha512(meta.dist?.integrity);
      if (d) integrity[`${name}@${v}`] = d;
    }
  });
  if (missing.length) {
    writeCache(root, 'npm-times.json', times);
    writeCache(root, 'npm-integrity.json', integrity);
  }
  return { times: new Map(Object.entries(times)), integrity: new Map(Object.entries(integrity)) };
}
