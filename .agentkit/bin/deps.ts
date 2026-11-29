// Managed by agentkit. Do not edit.
// Dependency policy for npm projects. Run with node (type stripping), no dependencies.
//   init   write .agentkit/deps.json from package.json
//   check  offline: manifest deps are allowlisted, registry-only, and match package-lock.json
//   audit  check + known vulnerabilities (OSV) + minimum release age (npm registry)
//   guard  Claude Code PreToolUse hook: deny installs and package runs outside the allowlist
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const CONFIG_REL = '.agentkit/deps.json';
const CACHE_REL = '.agentkit/.state/npm-times.json';
const FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const;
const POLICY = `Dependency policy: ${CONFIG_REL} (AGENTS.md, Dependencies).`;
const DAY_MS = 86_400_000;

interface Exception {
  kind: 'vuln' | 'young';
  package: string;
  version: string;
  id?: string;
  reason: string;
  expires: string;
}

export interface DepsConfig {
  npm: { allow: string[] };
  minReleaseAgeDays: number;
  exceptions: Exception[];
}

type DepMap = Record<string, string>;
type Manifest = Partial<Record<(typeof FIELDS)[number], DepMap>>;

class NetworkError extends Error {}

function readJson<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    throw new Error(`${relative(ROOT, path)}: invalid JSON`);
  }
}

function loadConfig(root: string): DepsConfig | null {
  const cfg = readJson<DepsConfig>(join(root, CONFIG_REL));
  if (cfg === null) return null;
  const ok =
    Array.isArray(cfg.npm?.allow) &&
    cfg.npm.allow.every((n) => typeof n === 'string') &&
    typeof cfg.minReleaseAgeDays === 'number' &&
    Array.isArray(cfg.exceptions) &&
    cfg.exceptions.every(
      (e) =>
        (e.kind === 'vuln' || e.kind === 'young') &&
        typeof e.package === 'string' &&
        typeof e.version === 'string' &&
        typeof e.reason === 'string' &&
        e.reason.length > 0 &&
        !Number.isNaN(Date.parse(e.expires)) &&
        (e.kind !== 'vuln' || typeof e.id === 'string'),
    );
  if (!ok)
    throw new Error(
      `${CONFIG_REL}: expected {npm:{allow:string[]}, minReleaseAgeDays:number, exceptions:[{kind,package,version,id?,reason,expires}]}`,
    );
  return cfg;
}

function manifestNames(pkg: Manifest): string[] {
  const names = new Set<string>();
  for (const f of FIELDS) for (const n of Object.keys(pkg[f] ?? {})) names.add(n);
  return [...names].sort();
}

// ---- init ----

export function init(root: string): number {
  const path = join(root, CONFIG_REL);
  if (existsSync(path)) {
    console.error(`deps: ${CONFIG_REL} exists; edit it instead`);
    return 1;
  }
  const pkg = readJson<Manifest>(join(root, 'package.json')) ?? {};
  const cfg: DepsConfig = { npm: { allow: manifestNames(pkg) }, minReleaseAgeDays: 7, exceptions: [] };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(cfg, null, 2)}\n`);
  console.log(`deps: wrote ${CONFIG_REL} (${cfg.npm.allow.length} packages)`);
  return 0;
}

// ---- check ----

// Registry specs are versions, ranges and tags. Anything with a scheme or path is not.
function isRegistrySpec(spec: string): boolean {
  return !/[:/]/.test(spec) && !/^[.~]/.test(spec);
}

function insideRoot(root: string, spec: string): boolean {
  const m = /^(?:file|link):(.*)$/.exec(spec);
  if (!m) return false;
  const rel = relative(root, resolve(root, m[1]));
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

interface CheckResult {
  errors: string[];
  manifest: boolean;
}

export function check(root: string): CheckResult {
  const pkg = readJson<Manifest>(join(root, 'package.json'));
  if (pkg === null) return { errors: [], manifest: false };
  const cfg = loadConfig(root);
  if (cfg === null) {
    return { errors: [`${CONFIG_REL} missing; run \`node .agentkit/bin/deps.ts init\` and commit it`], manifest: true };
  }
  const errors: string[] = [];
  const allow = new Set(cfg.npm.allow);
  for (const f of FIELDS) {
    for (const [name, spec] of Object.entries(pkg[f] ?? {})) {
      if (!allow.has(name)) errors.push(`${name} (${f}) is not in ${CONFIG_REL} npm.allow`);
      if (!isRegistrySpec(spec) && !insideRoot(root, spec) && !spec.startsWith('workspace:')) {
        errors.push(`${name} (${f}): "${spec}" is not a registry package`);
      }
    }
  }

  if (manifestNames(pkg).length > 0) {
    const lock = readJson<{ lockfileVersion?: number; packages?: Record<string, Manifest> }>(join(root, 'package-lock.json'));
    if (lock === null) {
      errors.push('package-lock.json missing; run `npm install` and commit it');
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
    }
  }
  return { errors, manifest: true };
}

function report(result: CheckResult): number {
  if (!result.manifest) {
    console.log('deps: no npm manifest');
    return 0;
  }
  if (result.errors.length === 0) {
    console.log('deps: ok');
    return 0;
  }
  for (const e of result.errors) console.error(`deps: ${e}`);
  console.error(POLICY);
  return 1;
}

// ---- audit ----

interface Locked {
  name: string;
  version: string;
}

function lockedPackages(root: string): Locked[] {
  const lock = readJson<{ packages?: Record<string, { version?: string; link?: boolean; resolved?: string }> }>(
    join(root, 'package-lock.json'),
  );
  const seen = new Map<string, Locked>();
  for (const [key, entry] of Object.entries(lock?.packages ?? {})) {
    const i = key.lastIndexOf('node_modules/');
    if (i < 0 || entry.link || !entry.version) continue;
    if (entry.resolved && !/^https?:/.test(entry.resolved)) continue;
    const name = key.slice(i + 'node_modules/'.length);
    seen.set(`${name}@${entry.version}`, { name, version: entry.version });
  }
  return [...seen.values()].sort((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`));
}

async function fetchJson(url: string, init?: RequestInit): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, headers: { 'user-agent': 'agentkit-deps', accept: 'application/json', ...init?.headers } });
  } catch (e) {
    const cause = (e as { cause?: { code?: string } }).cause?.code;
    throw new NetworkError(`${url} unreachable: ${cause ?? (e as Error).message}`);
  }
  if (!res.ok) throw new NetworkError(`${url}: HTTP ${res.status}`);
  return res.json();
}

async function osvVulns(pkgs: Locked[]): Promise<Map<string, string[]>> {
  const base = (process.env.AGENTKIT_OSV_URL ?? 'https://api.osv.dev').replace(/\/$/, '');
  const out = new Map<string, string[]>();
  for (let i = 0; i < pkgs.length; i += 1000) {
    const batch = pkgs.slice(i, i + 1000);
    const body = JSON.stringify({ queries: batch.map((p) => ({ package: { name: p.name, ecosystem: 'npm' }, version: p.version })) });
    const res = (await fetchJson(`${base}/v1/querybatch`, { method: 'POST', body, headers: { 'content-type': 'application/json' } })) as {
      results?: Array<{ vulns?: Array<{ id: string }> }>;
    };
    batch.forEach((p, j) => {
      const ids = res.results?.[j]?.vulns?.map((v) => v.id) ?? [];
      if (ids.length) out.set(`${p.name}@${p.version}`, ids);
    });
  }
  return out;
}

// Publish times never change; cached entries are never refetched.
async function publishTimes(root: string, pkgs: Locked[]): Promise<Map<string, string>> {
  const base = (process.env.AGENTKIT_NPM_REGISTRY ?? 'https://registry.npmjs.org').replace(/\/$/, '');
  const cachePath = join(root, CACHE_REL);
  let cache: Record<string, string> = {};
  try {
    cache = readJson<Record<string, string>>(cachePath) ?? {};
  } catch {
    cache = {};
  }
  const missing = [...new Set(pkgs.filter((p) => !cache[`${p.name}@${p.version}`]).map((p) => p.name))];
  const queue = [...missing];
  const worker = async () => {
    for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
      const doc = (await fetchJson(`${base}/${name.replace('/', '%2f')}`)) as { time?: Record<string, string> };
      for (const [v, t] of Object.entries(doc.time ?? {})) if (v !== 'created' && v !== 'modified') cache[`${name}@${v}`] = t;
    }
  };
  await Promise.all(Array.from({ length: Math.min(8, missing.length) }, worker));
  if (missing.length) {
    mkdirSync(dirname(cachePath), { recursive: true });
    writeFileSync(cachePath, `${JSON.stringify(cache)}\n`);
  }
  return new Map(Object.entries(cache));
}

export async function audit(root: string, now = Date.now()): Promise<number> {
  const checked = check(root);
  if (!checked.manifest || checked.errors.length) return report(checked);
  const cfg = loadConfig(root) as DepsConfig;
  const pkgs = lockedPackages(root);
  const active = cfg.exceptions.filter((e) => Date.parse(e.expires) > now);
  const excepted = (kind: Exception['kind'], p: Locked, id?: string) =>
    active.some((e) => e.kind === kind && e.package === p.name && e.version === p.version && (kind !== 'vuln' || e.id === id));

  let vulns: Map<string, string[]>;
  let times: Map<string, string>;
  try {
    vulns = await osvVulns(pkgs);
    times = await publishTimes(root, pkgs);
  } catch (e) {
    if (!(e instanceof NetworkError)) throw e;
    console.error(`deps: audit: ${e.message}`);
    return 2;
  }

  const findings: string[] = [];
  for (const p of pkgs) {
    const key = `${p.name}@${p.version}`;
    for (const id of vulns.get(key) ?? []) if (!excepted('vuln', p, id)) findings.push(`${key}: known vulnerability ${id}`);
    const t = times.get(key);
    if (t === undefined) {
      findings.push(`${key}: no publish time in registry`);
      continue;
    }
    const age = (now - Date.parse(t)) / DAY_MS;
    if (age < cfg.minReleaseAgeDays && !excepted('young', p)) {
      findings.push(`${key}: published ${Math.floor(age)} days ago; minReleaseAgeDays is ${cfg.minReleaseAgeDays}`);
    }
  }
  if (findings.length) {
    for (const f of findings) console.error(`deps: ${f}`);
    console.error(`${POLICY} Exceptions need a reason and an expiry date.`);
    return 1;
  }
  console.log(`deps: audit ok (${pkgs.length} packages)`);
  return 0;
}

// ---- guard ----

// Split a shell command into simple commands of words. Quotes group words; operators separate commands.
// Not a full shell parser: substitutions, functions and eval are not followed.
export function commands(src: string): string[][] {
  const out: string[][] = [];
  let words: string[] = [];
  let word = '';
  let inWord = false;
  const endWord = () => {
    if (inWord) words.push(word);
    word = '';
    inWord = false;
  };
  const endCmd = () => {
    endWord();
    if (words.length) out.push(words);
    words = [];
  };
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === "'") {
      const j = src.indexOf("'", i + 1);
      word += src.slice(i + 1, j < 0 ? src.length : j);
      inWord = true;
      i = j < 0 ? src.length : j;
    } else if (c === '"') {
      inWord = true;
      for (i++; i < src.length && src[i] !== '"'; i++) {
        if (src[i] === '\\' && i + 1 < src.length) i++;
        word += src[i];
      }
    } else if (c === '\\' && i + 1 < src.length) {
      word += src[++i];
      inWord = true;
    } else if (c === ';' || c === '&' || c === '|' || c === '\n' || c === '(' || c === ')' || c === '`') {
      endCmd();
    } else if (c === ' ' || c === '\t') {
      endWord();
    } else {
      word += c;
      inWord = true;
    }
  }
  endCmd();
  return out;
}

const WRAPPERS = new Set(['sudo', 'env', 'time', 'command', 'exec', 'nice', 'nohup']);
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

type Verdict = { deny: string } | null;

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

export function verdict(root: string, words: string[], allow: Set<string>): Verdict {
  let w = words;
  while (w.length && (WRAPPERS.has(w[0]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0]))) w = w.slice(1);
  const [cmd, ...rest] = w;
  const sub = rest.find((a) => !a.startsWith('-'));
  const after = sub === undefined ? [] : rest.slice(rest.indexOf(sub) + 1);
  switch (cmd) {
    case 'npm':
      if (sub !== undefined && NPM_INSTALL.has(sub)) return installVerdict(after.concat(rest.filter((a) => a.startsWith('-'))), allow);
      if (sub === 'exec' || sub === 'x') return execVerdict(root, after, allow);
      return null;
    case 'pnpm':
      if (sub === 'add' || ((sub === 'install' || sub === 'i') && after.some((a) => !a.startsWith('-')))) {
        return installVerdict(after.concat(rest.filter((a) => a.startsWith('-'))), allow);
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
        return installVerdict(after.concat(rest.filter((a) => a.startsWith('-'))), allow);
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

export function guard(root: string, input: string): string {
  let req: { tool_name?: string; tool_input?: { command?: unknown } };
  try {
    req = JSON.parse(input);
  } catch {
    return '';
  }
  if (req.tool_name !== 'Bash' || typeof req.tool_input?.command !== 'string') return '';
  let allow: Set<string>;
  try {
    allow = new Set(loadConfig(root)?.npm.allow ?? []);
  } catch {
    allow = new Set();
  }
  for (const words of commands(req.tool_input.command)) {
    const v = verdict(root, words, allow);
    if (v) {
      return JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: `agentkit: ${v.deny} ${POLICY}`,
        },
      });
    }
  }
  return '';
}

// ---- main ----

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function main(cmd: string | undefined): Promise<number> {
  switch (cmd) {
    case 'init':
      return init(ROOT);
    case 'check':
      return report(check(ROOT));
    case 'audit':
      return audit(ROOT);
    case 'guard': {
      const out = guard(ROOT, await readStdin());
      if (out) console.log(out);
      return 0;
    }
    default:
      console.error('usage: node .agentkit/bin/deps.ts init|check|audit|guard');
      return 1;
  }
}

// Unconditional entry point. `import.meta.main` needs Node 24.2+; on older Node it is undefined
// and the script would exit 0 without checking anything. Nothing imports this file.
const cmd = process.argv[2];
process.exitCode = await main(cmd).catch((e: Error) => {
  console.error(`deps: ${e.message}`);
  return cmd === 'guard' ? 0 : 1;
});
