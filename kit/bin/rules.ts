// Managed by agentkit. Do not edit.
// Audit rules 2 to 4 for one package, given what the registries and OSV report. See AGENTS.md, Dependencies.
//   2  advisories: MAL- always fails; on a changed package any advisory that no in-use version has fails;
//      on an unchanged package advisories and yanked crates are warnings; a changed yanked crate fails
//   3  a changed package is at least minReleaseAgeDays old, unless an advisory for an in-use version names
//      it as the fixed version, or a release exempt that way pins it exactly and the name is already in use
//   4  npm: a changed package with an in-use version keeps provenance within its major line and adds no
//      install script, unless rule 3 exempts it. Both come from the registry, never from the lockfile.
import type { Exception, Locked } from './common.ts';
import { DAY_MS, serviceDate } from './common.ts';
import { fixes } from './osv.ts';

export type Pkg = Pick<Locked, 'ecosystem' | 'name' | 'version'>;

export interface Facts {
  now: number;
  minAge: number;
  excepted(kind: Exception['kind'], p: Pkg, id?: string): boolean;
  inUse(p: Pkg): Locked[]; // the base lockfile's entries for this name
  vulns(p: Pkg): string[]; // prefetched advisory ids
  time(p: Pkg): string | undefined;
  yanked(p: Pkg): boolean; // cargo
  attested(p: Pkg): boolean | undefined; // npm: published with provenance; undefined when unknown
  installScript(p: Pkg): boolean | undefined; // npm: from the registry document, never the lockfile
}

export interface Finding {
  rule: number;
  text: string;
}

export const label = (p: Pkg) => `${p.name}@${p.version}${p.ecosystem === 'cargo' ? ' (crate)' : ''}`;

const isMal = (id: string) => id.startsWith('MAL-');

// Rule 2 for an unchanged package: MAL- advisories fail; everything else is a warning.
export function unchanged(p: Pkg, f: Facts): { findings: Finding[]; warnings: string[] } {
  const findings: Finding[] = [];
  const warnings: string[] = [];
  for (const id of f.vulns(p)) {
    if (isMal(id)) findings.push({ rule: 2, text: `${label(p)}: malicious package ${id}` });
    else warnings.push(`${label(p)}: known vulnerability ${id}`);
  }
  if (p.ecosystem === 'cargo' && f.yanked(p)) warnings.push(`${label(p)}: yanked from crates.io`);
  return { findings, warnings };
}

// Rule 3's first exemption: an advisory for an in-use version lists exactly this version as fixed.
export async function fixRelease(p: Pkg, f: Facts): Promise<boolean> {
  for (const u of f.inUse(p)) {
    for (const id of f.vulns(u)) if (await fixes(id, p.ecosystem, p.name, p.version)) return true;
  }
  return false;
}

const major = (v: string) => v.split('.')[0];

// Rules 2 to 4 for a changed package. `exempt`: rule 3 exempts it (fix release or pinned sibling).
// `bundled`: shipped inside its parent's tarball, so it has no release of its own to date or compare.
export function changed(p: Pkg, f: Facts, exempt: boolean, bundled = false): { findings: Finding[]; warnings: string[] } {
  const findings: Finding[] = [];
  const warnings: string[] = [];
  const inUse = f.inUse(p);
  const inUseIds = new Set(inUse.flatMap((u) => f.vulns(u)));
  for (const id of f.vulns(p)) {
    if (isMal(id)) findings.push({ rule: 2, text: `${label(p)}: malicious package ${id}` });
    else if (inUseIds.has(id)) warnings.push(`${label(p)}: known vulnerability ${id}`);
    else if (!f.excepted('vuln', p, id)) findings.push({ rule: 2, text: `${label(p)}: known vulnerability ${id}` });
  }
  if (p.ecosystem === 'cargo' && f.yanked(p) && !f.excepted('yanked', p))
    findings.push({ rule: 2, text: `${label(p)}: yanked from crates.io` });

  if (bundled) return { findings, warnings };
  const t = f.time(p);
  if (t === undefined) findings.push({ rule: 3, text: `${label(p)}: no publish time in registry` });
  else {
    const age = (f.now - serviceDate(t, `${label(p)} publish time`)) / DAY_MS;
    if (age < f.minAge && !exempt && !f.excepted('young', p)) {
      findings.push({ rule: 3, text: `${label(p)}: published ${Math.floor(age)} days ago; minReleaseAgeDays is ${f.minAge}` });
    }
  }

  if (p.ecosystem === 'npm' && inUse.length > 0 && !exempt && !f.excepted('trust', p)) {
    const had = inUse.find((u) => major(u.version) === major(p.version) && f.attested(u) === true);
    if (had && f.attested(p) === false) findings.push({ rule: 4, text: `${label(p)}: no provenance; ${label(had)} had it` });
    if (f.installScript(p) === true && !inUse.some((u) => f.installScript(u) === true)) {
      findings.push({ rule: 4, text: `${label(p)}: adds an install script; no in-use version had one` });
    }
  }
  return { findings, warnings };
}

// ---- versions ----

const PRE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export const stable = (v: string) => {
  const m = PRE.exec(v);
  return m !== null && m[4] === undefined;
};

// Semver precedence for x.y.z[-pre]; build metadata is ignored. Non-semver strings sort first.
export function compare(a: string, b: string): number {
  const x = PRE.exec(a);
  const y = PRE.exec(b);
  if (!x || !y) return x ? 1 : y ? -1 : 0;
  for (let i = 1; i <= 3; i++) {
    const d = Number(x[i]) - Number(y[i]);
    if (d !== 0) return d;
  }
  if (x[4] === undefined || y[4] === undefined) return (x[4] === undefined ? 1 : 0) - (y[4] === undefined ? 1 : 0);
  const pa = x[4].split('.');
  const pb = y[4].split('.');
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if (pa[i] === undefined) return -1;
    if (pb[i] === undefined) return 1;
    const na = /^\d+$/.test(pa[i]);
    const nb = /^\d+$/.test(pb[i]);
    if (na && nb && Number(pa[i]) !== Number(pb[i])) return Number(pa[i]) - Number(pb[i]);
    if (na !== nb) return na ? -1 : 1;
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

export const MAX_CANDIDATES = 10;

// The newest older stable versions, at most MAX_CANDIDATES.
export function candidates(version: string, all: Iterable<string>): string[] {
  return [...all]
    .filter((v) => stable(v) && compare(v, version) < 0)
    .sort((a, b) => compare(b, a))
    .slice(0, MAX_CANDIDATES);
}
