// Managed by agentkit. Do not edit.
// Shared config, IO and network helpers for deps.ts.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

export const CONFIG_REL = '.agentkit/deps.json';
export const STATE_REL = '.agentkit/.state';
export const POLICY = `Dependency policy: AGENTS.md, Dependencies. Exceptions: ${CONFIG_REL}, added by a person.`;
export const DAY_MS = 86_400_000;

export type Ecosystem = 'npm' | 'cargo';
export const OSV_ECOSYSTEM: Record<Ecosystem, string> = { npm: 'npm', cargo: 'crates.io' };

export const EXCEPTION_KINDS = ['vuln', 'young', 'yanked', 'trust', 'new'] as const;

export interface Exception {
  ecosystem?: Ecosystem; // default 'npm'
  kind: (typeof EXCEPTION_KINDS)[number];
  package: string;
  version: string;
  id?: string;
  reason: string;
  expires: string;
}

// npm.allow and cargo.allow from the allowlist era may still be present; they are not read.
export interface DepsConfig {
  minReleaseAgeDays: number;
  exceptions: Exception[];
}

export const DEFAULT_CONFIG: DepsConfig = { minReleaseAgeDays: 7, exceptions: [] };

// One resolved package from a lockfile.
export interface Locked {
  ecosystem: Ecosystem;
  name: string;
  version: string;
  digest?: string; // npm: sha512 SRI from the lockfile; cargo: Cargo.lock sha256 checksum
  bundled?: boolean; // npm: shipped inside its parent's tarball, so the lockfile has no integrity for it
  // npm, bundled: the nearest non-bundled ancestor and the install name it must list in bundleDependencies.
  bundler?: { name: string; version: string; child: string };
  deps?: Record<string, string>; // npm: dependencies and optionalDependencies of the lockfile entry
  key?: string; // npm: the lockfile key
  raw?: Record<string, unknown>; // the lockfile entry as written: compared with the base and the registry
  lockDeps?: string[]; // cargo: names in the Cargo.lock entry's dependencies
}

export interface CheckResult {
  errors: string[];
  manifest: boolean;
}

export class NetworkError extends Error {}
// HTTP 404: the registry does not know the name. A finding for that package, not an outage.
export class NotFound extends NetworkError {}
// A service answered, but not with an answer: a missing or unparseable field. Treated as an outage (exit 2),
// never as a pass.
export class Malformed extends NetworkError {}

// The one date parser for service answers: an ISO 8601 date-time, else Malformed.
export function serviceDate(v: unknown, what: string): number {
  const t = typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v) ? Date.parse(v) : Number.NaN;
  if (Number.isNaN(t)) throw new Malformed(`${what}: date ${JSON.stringify(v)} does not parse`);
  return t;
}

// A download count from a service answer: a finite non-negative number, else Malformed.
export function serviceCount(v: unknown, what: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new Malformed(`${what}: count ${JSON.stringify(v)} is not a number`);
  return v;
}

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function readJson<T>(path: string, root = process.cwd()): T | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    throw new Error(`${relative(root, path)}: invalid JSON`);
  }
}

export function writeJson(path: string, value: unknown, pretty = true): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value)}\n`);
}

const validException = (e: Exception) =>
  (e.ecosystem === undefined || e.ecosystem === 'npm' || e.ecosystem === 'cargo') &&
  EXCEPTION_KINDS.includes(e.kind) &&
  typeof e.package === 'string' &&
  typeof e.version === 'string' &&
  typeof e.reason === 'string' &&
  e.reason.length > 0 &&
  !Number.isNaN(Date.parse(e.expires)) &&
  (e.kind !== 'vuln' || typeof e.id === 'string');

// A missing file means the defaults. Unknown keys, including the old allowlists, are ignored.
export function loadConfig(root: string): DepsConfig {
  const cfg = readJson<Partial<DepsConfig>>(join(root, CONFIG_REL), root);
  if (cfg === null) return { ...DEFAULT_CONFIG };
  const minReleaseAgeDays = cfg.minReleaseAgeDays ?? DEFAULT_CONFIG.minReleaseAgeDays;
  const exceptions = cfg.exceptions ?? [];
  if (typeof minReleaseAgeDays !== 'number' || !Array.isArray(exceptions) || !exceptions.every(validException)) {
    throw new Error(
      `${CONFIG_REL}: expected {minReleaseAgeDays?:number, exceptions?:[{ecosystem?,kind:${EXCEPTION_KINDS.join('|')},package,version,id?,reason,expires}]}`,
    );
  }
  return { minReleaseAgeDays, exceptions };
}

// True when `target` resolves to a path strictly inside `root`.
export function inside(root: string, target: string): boolean {
  const rel = relative(root, resolve(root, target));
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

const userAgent = () => process.env.AGENTKIT_USER_AGENT ?? 'agentkit-deps';

async function request(url: string, init?: RequestInit): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, headers: { 'user-agent': userAgent(), ...init?.headers } });
  } catch (e) {
    const cause = (e as { cause?: { code?: string } }).cause?.code;
    throw new NetworkError(`${url} unreachable: ${cause ?? (e as Error).message}`);
  }
  if (res.status === 404) throw new NotFound(`${url}: HTTP 404`);
  if (!res.ok) throw new NetworkError(`${url}: HTTP ${res.status}`);
  return res;
}

export async function fetchJson(url: string, init?: RequestInit): Promise<unknown> {
  return (await request(url, { ...init, headers: { accept: 'application/json', ...init?.headers } })).json();
}

export async function fetchText(url: string): Promise<string> {
  return (await request(url)).text();
}

export const key = (p: Pick<Locked, 'ecosystem' | 'name' | 'version'>) => `${p.ecosystem}:${p.name}@${p.version}`;

// Registry caches: name@version -> immutable value (publish time, integrity), so entries never expire.
// Under CI they are neither read nor written: a committed cache must not feed the gate.
export const inCi = () => Boolean(process.env.CI);

export function readCache(root: string, file: string): Record<string, string> {
  if (inCi()) return {};
  try {
    return readJson<Record<string, string>>(join(root, STATE_REL, file), root) ?? {};
  } catch {
    return {};
  }
}

export function writeCache(root: string, file: string, cache: Record<string, string>): void {
  if (inCi()) return;
  writeJson(join(root, STATE_REL, file), cache, false);
}

// Run `fn` over `items` with at most `n` in flight.
export async function pool<T>(items: T[], n: number, fn: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  const worker = async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await fn(item);
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const globRe = (seg: string) =>
  new RegExp(
    `^${seg
      .replace(/[.+^${}()|\\]/g, '\\$&')
      .replace(/\*/g, '[^/]*')
      .replace(/\?/g, '[^/]')}$`,
  );

// Directories matching a workspace pattern; `*` and `?` match within one path segment.
export function expand(root: string, pattern: string): string[] {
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
