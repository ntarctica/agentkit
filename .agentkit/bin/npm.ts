// Managed by agentkit. Do not edit.
// npm: package.json specs and shell verdicts. Lockfile checks and registry lookups are in npmlock.ts.
import { join } from 'node:path';
import { inside, readJson } from './common.ts';

export const FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const;
type DepMap = Record<string, string>;
export type Manifest = Partial<Record<(typeof FIELDS)[number], DepMap>>;

export function names(pkg: Manifest): string[] {
  const out = new Set<string>();
  for (const f of FIELDS) for (const n of Object.keys(pkg[f] ?? {})) out.add(n);
  return [...out].sort();
}

// npm reads a spec ending in a tarball extension as a local file, whatever else it looks like.
export const TARBALL = /\.(?:tgz|tar\.gz|tar)$/i;

// Registry specs are versions, ranges and tags. Anything with a scheme, a path or a tarball name is not.
// npm-package-arg isFilespec: a leading ".", "~/", "/" or "\\" is a path. "~1.2.3" is a semver range.
const PATHSPEC = /^(?:\.|~\/|[/\\])/;

export const isRegistrySpec = (spec: string) => !/[:/\\]/.test(spec) && !PATHSPEC.test(spec) && !TARBALL.test(spec);

// file:/link: inside the repo and workspace: are local and allowed. The tarball suffix decides first, as in
// npm: any spec ending in one is a local tarball, allowed only as a file: path inside the repository.
export function specAllowed(root: string, spec: string): boolean {
  if (TARBALL.test(spec)) return spec.startsWith('file:') && inside(root, spec.slice('file:'.length));
  if (isRegistrySpec(spec)) return true;
  if (spec.startsWith('workspace:')) return true;
  const m = /^(?:file|link):(.*)$/.exec(spec);
  return m !== null && inside(root, m[1]);
}

export function seed(root: string): string[] {
  return names(readJson<Manifest>(join(root, 'package.json'), root) ?? {});
}

// ---- shell verdicts ----

export type Verdict = { deny: string } | null;

// What the guard knows about the project's lockfile, offline.
export interface LockView {
  inSync(): boolean; // a bare install would not rewrite package-lock.json
  has(name: string): boolean; // the lockfile has an entry with this real name
  bin(name: string): boolean; // node_modules/.bin/<name> exists
}

export const SEQUENCE =
  'Change the lockfile with scripts ignored: `npm install <pkg> --package-lock-only --ignore-scripts`, then run `verbs/audit`, then `npm ci`. ' +
  'For a fix newer than the release-age setting, add `--min-release-age=0` to the lock-only step; the audit decides.';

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
const UPDATE = new Set(['update', 'up', 'upgrade', 'udpate']);
const GLOBAL_FLAGS = new Set(['-g', '--global', '--location=global']);
const FROZEN = new Set(['--frozen-lockfile', '--immutable', '--ci']);
// Flags that take the next word as their value.
const VALUE_FLAGS = new Set(['-w', '--workspace', '--prefix', '-C', '--dir', '--filter', '--cwd', '--tag', '--save-prefix']);

function specName(spec: string): string {
  const at = spec.indexOf('@', spec.startsWith('@') ? 1 : 0);
  return at < 0 ? spec : spec.slice(0, at);
}

// A bare registry package: name, name@range, @scope/name, @scope/name@range.
function isRegistryArg(spec: string): boolean {
  const name = specName(spec);
  const version = spec.slice(name.length + 1);
  if (/[:]/.test(spec) || PATHSPEC.test(spec) || TARBALL.test(spec)) return false;
  if (!name.startsWith('@') && name.includes('/')) return false;
  if (name.startsWith('@') && name.split('/').length !== 2) return false;
  return !/[/]/.test(version);
}

function positionals(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (VALUE_FLAGS.has(args[i])) i++;
    else if (!args[i].startsWith('-')) out.push(args[i]);
  }
  return out;
}

// Lock-only with scripts ignored: the lockfile changes, nothing runs, and the audit sees it before `npm ci`.
// A boolean npm flag after all its spellings: --x and --x=true set it, --x=false and --no-x clear it; the last wins.
function flag(args: string[], name: string): boolean {
  let on = false;
  for (const a of args) {
    if (a === `--${name}` || a === `--${name}=true`) on = true;
    else if (a === `--${name}=false` || a === `--no-${name}`) on = false;
  }
  return on;
}

const safe = (args: string[]) => {
  const updateLockfile = args.includes('--mode=update-lockfile');
  const lockOnly = flag(args, 'package-lock-only') || flag(args, 'lockfile-only') || updateLockfile;
  return lockOnly && (flag(args, 'ignore-scripts') || updateLockfile);
};

// `changes`: the command rewrites the lockfile even without package arguments (update, add).
function installVerdict(args: string[], lock: LockView, changes: boolean): Verdict {
  if (args.some((a) => GLOBAL_FLAGS.has(a))) return { deny: 'global installs are blocked; install into the project instead.' };
  if (args.some((a) => a === '--registry' || a.startsWith('--registry='))) return { deny: 'custom registries are blocked.' };
  const pkgs = positionals(args);
  for (const a of pkgs) if (!isRegistryArg(a)) return { deny: `"${a}" is not a registry package.` };
  if (safe(args)) return null;
  if (!changes && pkgs.length === 0 && (args.some((a) => FROZEN.has(a)) || lock.inSync())) return null;
  return { deny: `this install can change the lockfile and run install scripts. ${SEQUENCE}` };
}

function execVerdict(args: string[], lock: LockView): Verdict {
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
    if (isRegistryArg(positional) && specName(positional) === bin && lock.bin(bin)) return null;
    pkgs.push(positional);
  }
  for (const p of pkgs) {
    if (!isRegistryArg(p)) return { deny: `"${p}" is not a registry package.` };
    if (!lock.has(specName(p))) return { deny: `${specName(p)} is neither installed nor in the lockfile. ${SEQUENCE}` };
  }
  return null;
}

// `cmd` is the program after wrappers; `rest` its arguments. Null: not an npm-family command, or allowed.
export function shellVerdict(cmd: string, rest: string[], lock: LockView): Verdict {
  const subAt = rest.findIndex((a) => !a.startsWith('-'));
  const sub = subAt < 0 ? undefined : rest[subAt];
  const args = subAt < 0 ? rest : [...rest.slice(0, subAt), ...rest.slice(subAt + 1)];
  const withPkgs = positionals(args).length > 0;
  switch (cmd) {
    case 'npm':
      if (sub !== undefined && NPM_INSTALL.has(sub)) return installVerdict(args, lock, false);
      if (sub !== undefined && UPDATE.has(sub)) return installVerdict(args, lock, true);
      if (sub === 'exec' || sub === 'x') return execVerdict(rest.slice(subAt + 1), lock);
      return null;
    case 'pnpm':
      if (sub === 'add' || sub === 'update' || sub === 'up' || sub === 'upgrade') return installVerdict(args, lock, true);
      if (sub === 'install' || sub === 'i') return installVerdict(args, lock, withPkgs);
      if (sub === 'dlx') return execVerdict(rest.slice(subAt + 1), lock);
      return null;
    case 'yarn':
      if (sub === 'global') return { deny: 'global installs are blocked; install into the project instead.' };
      if ((sub === undefined && rest.length === 0) || sub === 'install') return installVerdict(args, lock, false);
      if (sub === 'add' || sub === 'up' || sub === 'upgrade') return installVerdict(args, lock, true);
      if (sub === 'dlx') return execVerdict(rest.slice(subAt + 1), lock);
      return null;
    case 'bun':
      if (sub === 'add' || sub === 'a' || sub === 'update') return installVerdict(args, lock, true);
      if (sub === 'install' || sub === 'i') return installVerdict(args, lock, withPkgs);
      if (sub === 'x') return execVerdict(rest.slice(subAt + 1), lock);
      return null;
    case 'npx':
    case 'pnpx':
    case 'bunx':
      return execVerdict(rest, lock);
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
