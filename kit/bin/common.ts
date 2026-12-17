// Managed by agentkit. Do not edit.
// Shared config, IO and network helpers for deps.ts.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

export const CONFIG_REL = '.agentkit/deps.json';
export const STATE_REL = '.agentkit/.state';
export const POLICY = `Dependency policy: ${CONFIG_REL} (AGENTS.md, Dependencies).`;
export const DAY_MS = 86_400_000;

export type Ecosystem = 'npm' | 'cargo';

export interface Exception {
  ecosystem?: Ecosystem; // default 'npm'
  kind: 'vuln' | 'young' | 'yanked';
  package: string;
  version: string;
  id?: string;
  reason: string;
  expires: string;
}

export interface DepsConfig {
  npm: { allow: string[] };
  cargo?: { allow: string[] };
  minReleaseAgeDays: number;
  exceptions: Exception[];
}

// One resolved package from a lockfile.
export interface Locked {
  ecosystem: Ecosystem;
  name: string;
  version: string;
  digest?: string; // npm: sha512 SRI from the lockfile; cargo: Cargo.lock sha256 checksum
  bundled?: boolean; // npm: shipped inside its parent's tarball, so the lockfile has no integrity for it
}

export interface CheckResult {
  errors: string[];
  manifest: boolean;
}

export class NetworkError extends Error {}
// HTTP 404: the registry does not know the name. A finding for that package, not an outage.
export class NotFound extends NetworkError {}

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

const isStringList = (v: unknown): v is string[] => Array.isArray(v) && v.every((n) => typeof n === 'string');

export function loadConfig(root: string): DepsConfig | null {
  const cfg = readJson<DepsConfig>(join(root, CONFIG_REL), root);
  if (cfg === null) return null;
  const ok =
    isStringList(cfg.npm?.allow) &&
    (cfg.cargo === undefined || isStringList(cfg.cargo.allow)) &&
    typeof cfg.minReleaseAgeDays === 'number' &&
    Array.isArray(cfg.exceptions) &&
    cfg.exceptions.every(
      (e) =>
        (e.ecosystem === undefined || e.ecosystem === 'npm' || e.ecosystem === 'cargo') &&
        (e.kind === 'vuln' || e.kind === 'young' || e.kind === 'yanked') &&
        typeof e.package === 'string' &&
        typeof e.version === 'string' &&
        typeof e.reason === 'string' &&
        e.reason.length > 0 &&
        !Number.isNaN(Date.parse(e.expires)) &&
        (e.kind !== 'vuln' || typeof e.id === 'string'),
    );
  if (!ok) {
    throw new Error(
      `${CONFIG_REL}: expected {npm:{allow:string[]}, cargo?:{allow:string[]}, minReleaseAgeDays:number, exceptions:[{ecosystem?,kind,package,version,id?,reason,expires}]}`,
    );
  }
  return cfg;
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

const OSV_ECOSYSTEM: Record<Ecosystem, string> = { npm: 'npm', cargo: 'crates.io' };

export const key = (p: Locked) => `${p.ecosystem}:${p.name}@${p.version}`;

export async function osvVulns(pkgs: Locked[]): Promise<Map<string, string[]>> {
  const base = (process.env.AGENTKIT_OSV_URL ?? 'https://api.osv.dev').replace(/\/$/, '');
  const out = new Map<string, string[]>();
  for (let i = 0; i < pkgs.length; i += 1000) {
    const batch = pkgs.slice(i, i + 1000);
    const body = JSON.stringify({
      queries: batch.map((p) => ({ package: { name: p.name, ecosystem: OSV_ECOSYSTEM[p.ecosystem] }, version: p.version })),
    });
    const res = (await fetchJson(`${base}/v1/querybatch`, { method: 'POST', body, headers: { 'content-type': 'application/json' } })) as {
      results?: Array<{ vulns?: Array<{ id: string }> }>;
    };
    batch.forEach((p, j) => {
      const ids = res.results?.[j]?.vulns?.map((v) => v.id) ?? [];
      if (ids.length) out.set(key(p), ids);
    });
  }
  return out;
}

// Registry caches: name@version -> immutable value (publish time, integrity), so entries never expire.
// Under CI they are neither read nor written: a committed cache must not feed the gate.
const inCi = () => Boolean(process.env.CI);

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
