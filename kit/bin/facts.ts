// Managed by agentkit. Do not edit.
// Audit state, and the registry facts rules.ts reads: publish times, provenance and install scripts per
// version, exceptions, versions in use. Also the suggested older version for a package that fails.
import type { DepsConfig, Exception, Locked } from './common.ts';
import { key, serviceDate } from './common.ts';
import type { CratesApi, IndexEntry } from './crates.ts';
import type { NpmRegistry } from './npmreg.ts';
import { queryVulns } from './osv.ts';
import type { Facts, Pkg } from './rules.ts';
import { candidates, changed, fixRelease, label, unchanged } from './rules.ts';

export interface State {
  root: string;
  cfg: DepsConfig;
  cur: Locked[];
  baseKeys: Set<string>;
  inUse: Map<string, Locked[]>; // eco:name -> base entries
  npm: NpmRegistry;
  crates: CratesApi;
  index: Map<string, IndexEntry>;
  vulns: Map<string, string[]>;
}

export const nameKey = (p: Pick<Locked, 'ecosystem' | 'name'>) => `${p.ecosystem}:${p.name}`;

export function excepted(cfg: DepsConfig, now: number) {
  const active = cfg.exceptions.filter((e) => Date.parse(e.expires) > now);
  return (kind: Exception['kind'], p: Pkg, id?: string) =>
    active.some(
      (e) =>
        (e.ecosystem ?? 'npm') === p.ecosystem &&
        e.kind === kind &&
        e.package === p.name &&
        e.version === p.version &&
        (kind !== 'vuln' || e.id === id),
    );
}

export class FactStore {
  readonly times = new Map<string, string | undefined>();
  readonly attested = new Map<string, boolean | undefined>();
  readonly scripts = new Map<string, boolean | undefined>();
  readonly s: State;

  constructor(s: State) {
    this.s = s;
  }

  facts(now: number): Facts {
    const s = this.s;
    return {
      now,
      minAge: s.cfg.minReleaseAgeDays,
      excepted: excepted(s.cfg, now),
      inUse: (p) => s.inUse.get(nameKey(p)) ?? [],
      vulns: (p) => s.vulns.get(key(p)) ?? [],
      time: (p) => this.times.get(key(p)),
      yanked: (p) => s.index.get(`${p.name}@${p.version}`)?.yanked === true,
      attested: (p) => this.attested.get(key(p)),
      installScript: (p) => this.scripts.get(key(p)),
    };
  }

  // Load times, provenance and install scripts for `pkgs`, from the caches where possible.
  async load(pkgs: Pkg[]): Promise<void> {
    const s = this.s;
    for (const p of pkgs) {
      if (this.times.has(key(p))) continue;
      if (p.ecosystem === 'cargo') {
        const doc = s.crates.cachedTime(p.name, p.version) === undefined ? await s.crates.doc(p.name) : undefined;
        if (doc !== undefined && !doc?.versions.has(p.version)) {
          this.times.set(key(p), undefined); // not in the registry: rule 1 and rule 3 report it
          continue;
        }
        const t = s.crates.cachedTime(p.name, p.version) ?? doc?.versions.get(p.version);
        serviceDate(t, `crates.io ${p.name}@${p.version} publish time`);
        this.times.set(key(p), t);
        continue;
      }
      const info = await s.npm.version(p.name, p.version);
      // A version the registry knows has a publish time that parses; anything else is a malformed answer.
      if (info) serviceDate(info.time, `npm registry ${p.name}@${p.version} publish time`);
      this.times.set(key(p), info?.time);
      if (info) {
        this.attested.set(key(p), info.attested);
        this.scripts.set(key(p), info.installScript);
      }
    }
  }
}

// An exact pin of `p` in release `q`'s dependencies.
export function pins(s: State, q: Locked, p: Locked): boolean {
  if (q.ecosystem !== p.ecosystem) return false;
  if (q.ecosystem === 'npm') {
    const spec = q.deps?.[p.name];
    return spec === p.version || spec === `=${p.version}`;
  }
  return (s.index.get(`${q.name}@${q.version}`)?.deps ?? []).some((d) => d.name === p.name && d.req.replace(/\s/g, '') === `=${p.version}`);
}

// The newest older stable version that passes rules 2 to 4, from at most 10 candidates.
export async function suggest(store: FactStore, f: Facts, p: Locked): Promise<string> {
  const s = store.s;
  const none = `${label(p)}: no passing version found`;
  if (p.bundled) return none;
  const all = p.ecosystem === 'cargo' ? (await s.crates.doc(p.name))?.versions : (await s.npm.doc(p.name))?.versions;
  if (!all) return none;
  const cands: Pkg[] = candidates(p.version, all.keys()).map((version) => ({ ecosystem: p.ecosystem, name: p.name, version }));
  await queryVulns(cands, s.vulns);
  await store.load(cands);
  for (const c of cands) {
    const res = s.baseKeys.has(key(c)) ? unchanged(c, f) : changed(c, f, await fixRelease(c, f));
    if (res.findings.length === 0) return `${label(p)}: try ${p.name}@${c.version}`;
  }
  return none;
}
