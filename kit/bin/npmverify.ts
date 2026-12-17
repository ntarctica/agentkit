// Managed by agentkit. Do not edit.
// Principle: a changed lock entry must say exactly what the registry says about that version. npm acts on the
// lockfile without rereading the registry: it links bin from it, runs install scripts it flags, resolves the
// dependency edges it lists, and skips packages by its platform fields. So every such field of a changed entry
// is compared with the registry's version document after the normalisation npm applies to that document
// (@npmcli/package-json normalize steps, @npmcli/arborist shrinkwrap metaFieldFromPkg).
import { posix } from 'node:path';
import { isRegistrySpec } from './npm.ts';

// Fields npm writes into a lockfile entry for an installed package (arborist shrinkwrap pkgMetaKeys,
// nodeMetaKeys and tree flags).
const POSITION = new Set([
  'name',
  'version',
  'resolved',
  'integrity',
  'link',
  'dev',
  'optional',
  'devOptional',
  'peer',
  'extraneous',
  'inBundle',
]);
const INFORMATIONAL = new Set(['license', 'funding', 'deprecated']);
export const COMPARED = [
  'dependencies',
  'optionalDependencies',
  'peerDependencies',
  'peerDependenciesMeta',
  'bundleDependencies',
  'acceptDependencies',
  'engines',
  'os',
  'cpu',
  'libc',
  'bin',
  'workspaces',
] as const;
const FLAGS = new Set(['hasInstallScript', 'hasShrinkwrap']);
const EDGES = ['dependencies', 'optionalDependencies', 'peerDependencies'] as const;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

// metaFieldFromPkg: falsy values and empty objects or arrays are not written.
function present(v: unknown): unknown {
  if (!v) return undefined;
  if (typeof v === 'object' && Object.keys(v as object).length === 0) return undefined;
  return v;
}

// secureAndUnixifyPath: "./bin/x.js" -> "bin/x.js"; a path that escapes resolves inside the package.
function securePath(ref: string): string {
  const s = posix.join('.', posix.join('/', ref.replace(/\\/g, '/')));
  return s.startsWith('./') || s === '.' ? '' : s;
}

function normalizeBin(name: string, bin: unknown): Obj | undefined {
  let b: unknown = bin;
  if (typeof b === 'string') b = { [name]: b };
  else if (Array.isArray(b)) b = Object.fromEntries(b.map((k) => [posix.basename(String(k)), k]));
  if (!isObj(b)) return undefined;
  const out: Obj = {};
  for (const [k, v] of Object.entries(b)) {
    if (typeof v !== 'string') continue;
    const base = posix.basename(securePath(k));
    const target = securePath(v);
    if (base && target) out[base] = target;
  }
  return out;
}

// The registry's version document as npm turns it into lock entry fields.
export function registryMeta(name: string, doc: Obj): Obj {
  const d: Obj = { ...doc };
  if (d.bundleDependencies === undefined && d.bundledDependencies !== undefined) d.bundleDependencies = d.bundledDependencies;
  const bd = d.bundleDependencies;
  if (bd === false) d.bundleDependencies = [];
  else if (bd === true) d.bundleDependencies = Object.keys(isObj(d.dependencies) ? d.dependencies : {});
  else if (isObj(bd)) d.bundleDependencies = Object.keys(bd);
  else if (!Array.isArray(bd)) delete d.bundleDependencies;
  if (isObj(d.dependencies) && isObj(d.optionalDependencies)) {
    const deps = { ...d.dependencies };
    for (const n of Object.keys(d.optionalDependencies)) delete deps[n];
    d.dependencies = deps;
  }
  if (d.bin !== undefined) d.bin = normalizeBin(name.slice(name.lastIndexOf('/') + 1), d.bin);
  const out: Obj = {};
  for (const k of COMPARED) {
    const v = present(d[k]);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

// Deep equality; object key order is ignored, array order is not.
function equal(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => equal(x, b[i]));
  }
  if (isObj(a) && isObj(b)) {
    const ka = Object.keys(a);
    return ka.length === Object.keys(b).length && ka.every((k) => Object.hasOwn(b, k) && equal(a[k], b[k]));
  }
  return a === b;
}

// An npm: alias names a registry package: npm:<name>@<range>.
function registryEdge(spec: string): boolean {
  const m = /^npm:((?:@[^/@]+\/)?[^/@]+)(?:@(.*))?$/.exec(spec);
  if (m) return m[2] === undefined || isRegistrySpec(m[2]);
  return isRegistrySpec(spec);
}

const show = (v: unknown) => (v === undefined ? 'none' : JSON.stringify(v));

// Findings for one changed lock entry against its registry version document. `label` names the entry.
export function verifyEntry(label: string, name: string, entry: Obj, doc: Obj, installScript: boolean): string[] {
  const out: string[] = [];
  const reg = registryMeta(name, doc);
  for (const field of Object.keys(entry)) {
    if (!POSITION.has(field) && !INFORMATIONAL.has(field) && !FLAGS.has(field) && !(COMPARED as readonly string[]).includes(field)) {
      out.push(`${label}: lock entry field "${field}" is not one npm writes`);
    }
  }
  for (const field of COMPARED) {
    const lock = present(field === 'bin' && entry.bin !== undefined ? normalizeBin(name, entry.bin) : entry[field]);
    if (!equal(lock, reg[field])) out.push(`${label}: lockfile ${field} ${show(lock)} differs from the registry ${show(reg[field])}`);
  }
  if (installScript && entry.hasInstallScript !== true)
    out.push(`${label}: the registry has an install script; the lock entry does not say so`);
  if ((entry.hasShrinkwrap === true) !== (doc._hasShrinkwrap === true)) {
    out.push(`${label}: lockfile hasShrinkwrap ${show(entry.hasShrinkwrap)} differs from the registry ${show(doc._hasShrinkwrap)}`);
  }
  for (const f of EDGES) {
    const edges = entry[f];
    if (!isObj(edges)) continue;
    for (const [dep, spec] of Object.entries(edges)) {
      if (typeof spec === 'string' && registryEdge(spec)) continue;
      const agrees = isObj(doc[f]) && (doc[f] as Obj)[dep] === spec;
      out.push(
        `${label}: dependency ${dep} is ${JSON.stringify(spec)}, which installs from outside the registry${agrees ? ' (the registry lists the same spec)' : ''}`,
      );
    }
  }
  return out;
}
