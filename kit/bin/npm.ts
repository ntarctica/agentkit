// Managed by agentkit. Do not edit.
// npm: package.json specs and shell verdicts. Lockfile checks and registry lookups are in npmlock.ts.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_REL, inside, readJson } from './common.ts';

export const FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const;
type DepMap = Record<string, string>;
export type Manifest = Partial<Record<(typeof FIELDS)[number], DepMap>>;

export function names(pkg: Manifest): string[] {
  const out = new Set<string>();
  for (const f of FIELDS) for (const n of Object.keys(pkg[f] ?? {})) out.add(n);
  return [...out].sort();
}

// Registry specs are versions, ranges and tags. Anything with a scheme or path is not.
// file:/link: inside the repo and workspace: are local and allowed.
export function specAllowed(root: string, spec: string): boolean {
  if (!/[:/]/.test(spec) && !/^[.~]/.test(spec)) return true;
  if (spec.startsWith('workspace:')) return true;
  const m = /^(?:file|link):(.*)$/.exec(spec);
  return m !== null && inside(root, m[1]);
}

export const isRegistrySpec = (spec: string) => !/[:/]/.test(spec) && !/^[.~]/.test(spec);

export function seed(root: string): string[] {
  return names(readJson<Manifest>(join(root, 'package.json'), root) ?? {});
}

// ---- shell verdicts ----

export type Verdict = { deny: string } | null;

const NPM_INSTALL = new Set([
  'install',
  'i',
  'add',
  'in',
  'ins',
  'inst',
  'insta',
  'instal',
  'isnt',
  'isnta',
  'isntal',
  'isntall',
  'install-test',
  'it',
]);
const GLOBAL_FLAGS = new Set(['-g', '--global', '--location=global']);

function specName(spec: string): string {
  const at = spec.indexOf('@', spec.startsWith('@') ? 1 : 0);
  return at < 0 ? spec : spec.slice(0, at);
}

// A bare registry package: name, name@range, @scope/name, @scope/name@range.
function isRegistryArg(spec: string): boolean {
  const name = specName(spec);
  const version = spec.slice(name.length + 1);
  if (/[:]/.test(spec) || /^[.~/]/.test(spec)) return false;
  if (!name.startsWith('@') && name.includes('/')) return false;
  if (name.startsWith('@') && name.split('/').length !== 2) return false;
  return !/[/]/.test(version);
}

function installVerdict(args: string[], allow: Set<string>): Verdict {
  if (args.some((a) => GLOBAL_FLAGS.has(a))) return { deny: 'global installs are blocked; install into the project instead.' };
  if (args.some((a) => a === '--registry' || a.startsWith('--registry='))) return { deny: 'custom registries are blocked.' };
  for (const a of args) {
    if (a.startsWith('-')) continue;
    if (!isRegistryArg(a)) return { deny: `"${a}" is not a registry package.` };
    const name = specName(a);
    if (!allow.has(name)) return { deny: `${name} is not in ${CONFIG_REL} npm.allow. Ask the user to approve it; do not edit that file.` };
  }
  return null;
}

function execVerdict(root: string, args: string[], allow: Set<string>): Verdict {
  const pkgs: string[] = [];
  let positional: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-p' || a === '--package') pkgs.push(args[++i] ?? '');
    else if (a.startsWith('--package=')) pkgs.push(a.slice('--package='.length));
    else if (a === '-c' || a === '--call') return { deny: 'package runs with -c/--call are blocked.' };
    else if (a === '--') {
      positional = args[i + 1];
      break;
    } else if (a.startsWith('-')) continue;
    else {
      positional = a;
      break;
    }
  }
  if (pkgs.length === 0 && positional !== undefined) {
    const bin = specName(positional).split('/').pop() ?? positional;
    if (isRegistryArg(positional) && existsSync(join(root, 'node_modules/.bin', bin)) && specName(positional) === bin) return null;
    pkgs.push(positional);
  }
  return installVerdict(pkgs, allow);
}

// `cmd` is the program after wrappers; `rest` its arguments. Null: not an npm-family command or allowed.
export function shellVerdict(root: string, cmd: string, rest: string[], allow: Set<string>): Verdict {
  const sub = rest.find((a) => !a.startsWith('-'));
  const after = sub === undefined ? [] : rest.slice(rest.indexOf(sub) + 1);
  const flags = rest.filter((a) => a.startsWith('-'));
  switch (cmd) {
    case 'npm':
      if (sub !== undefined && NPM_INSTALL.has(sub)) return installVerdict(after.concat(flags), allow);
      if (sub === 'exec' || sub === 'x') return execVerdict(root, after, allow);
      return null;
    case 'pnpm':
      if (sub === 'add' || ((sub === 'install' || sub === 'i') && after.some((a) => !a.startsWith('-')))) {
        return installVerdict(after.concat(flags), allow);
      }
      if (sub === 'dlx') return execVerdict(root, after, allow);
      return null;
    case 'yarn':
      if (sub === 'global') return { deny: 'global installs are blocked; install into the project instead.' };
      if (sub === 'add') return installVerdict(after, allow);
      if (sub === 'dlx') return execVerdict(root, after, allow);
      return null;
    case 'bun':
      if (sub === 'add' || sub === 'a' || ((sub === 'install' || sub === 'i') && after.some((a) => !a.startsWith('-')))) {
        return installVerdict(after.concat(flags), allow);
      }
      if (sub === 'x') return execVerdict(root, after, allow);
      return null;
    case 'npx':
    case 'pnpx':
    case 'bunx':
      return execVerdict(root, rest, allow);
    default:
      return null;
  }
}

// Dependencies declared in package.json text: name -> spec. Throws on invalid JSON.
export function manifestDeps(text: string): Map<string, string> {
  const pkg = JSON.parse(text) as Manifest;
  const out = new Map<string, string>();
  for (const f of FIELDS) for (const [n, s] of Object.entries(pkg[f] ?? {})) out.set(n, String(s));
  return out;
}
