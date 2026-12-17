// Managed by agentkit. Do not edit.
// `deps.ts audit`: rule 1 (registry source, real name, integrity) online, rules 2 to 4 per package (rules.ts),
// rule 5 for new direct dependencies, and a suggested older version for each package that fails rules 2 to 4.
// Speed: npm documents are fetched for changed packages, for bundling ancestors, and outside CI for unchanged
// packages whose integrity is not cached yet. Under CI, unchanged packages get OSV only.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { baseFile, baseRev, changedDependencyFiles } from './base.ts';
import * as cargo from './cargo.ts';
import type { CheckResult, DepsConfig, Exception, Locked } from './common.ts';
import { DAY_MS, inCi, key, loadConfig, NetworkError, POLICY } from './common.ts';
import { uncovered } from './coverage.ts';
import type { IndexEntry } from './crates.ts';
import { CratesApi, indexEntries } from './crates.ts';
import * as npmlock from './npmlock.ts';
import { NpmRegistry, weeklyDownloads } from './npmreg.ts';
import { prefetch, queryVulns } from './osv.ts';
import type { Facts, Finding, Pkg } from './rules.ts';
import { candidates, changed, fixRelease, label, unchanged } from './rules.ts';

const NEW_MIN_AGE_DAYS = 90;
const NEW_MIN_DOWNLOADS = 10_000;

export function check(root: string): CheckResult {
  const results = [npmlock.check(root), cargo.check(root)];
  const manifest = results.some((r) => r.manifest);
  let errors = results.flatMap((r) => r.errors);
  if (manifest) errors = [...errors, ...uncovered(root)];
  return { errors, manifest };
}

export function report(result: CheckResult): number {
  if (!result.manifest) {
    console.log('deps: no npm manifest, no cargo manifest');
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

interface State {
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

const nameKey = (p: Pick<Locked, 'ecosystem' | 'name'>) => `${p.ecosystem}:${p.name}`;

function excepted(cfg: DepsConfig, now: number) {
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

async function versionInfo(s: State, p: Pkg) {
  if (p.ecosystem === 'cargo') return { time: (await s.crates.doc(p.name))?.versions.get(p.version) };
  return (await s.npm.doc(p.name))?.versions.get(p.version);
}

function facts(s: State, now: number, times: Map<string, string | undefined>, attested: Map<string, boolean | undefined>): Facts {
  return {
    now,
    minAge: s.cfg.minReleaseAgeDays,
    excepted: excepted(s.cfg, now),
    inUse: (p) => s.inUse.get(nameKey(p)) ?? [],
    vulns: (p) => s.vulns.get(key(p)) ?? [],
    time: (p) => times.get(key(p)),
    yanked: (p) => s.index.get(`${p.name}@${p.version}`)?.yanked === true,
    attested: (p) => attested.get(key(p)),
  };
}

// Load times and provenance flags for `pkgs` into the maps `facts` reads.
async function loadFacts(s: State, pkgs: Pkg[], times: Map<string, string | undefined>, attested: Map<string, boolean | undefined>) {
  for (const p of pkgs) {
    if (times.has(key(p))) continue;
    const cached = p.ecosystem === 'cargo' ? s.crates.cachedTime(p.name, p.version) : s.npm.cachedTime(p.name, p.version);
    const needDoc = cached === undefined || (p.ecosystem === 'npm' && (s.inUse.get(nameKey(p))?.length ?? 0) > 0);
    const info = needDoc ? await versionInfo(s, p) : undefined;
    times.set(key(p), info?.time ?? cached);
    if (info && 'attested' in info) attested.set(key(p), info.attested);
  }
}

// Rule 1 for one package. Returns findings; `bundledOk` false when a bundle claim fails.
async function rule1(s: State, p: Locked, isChanged: boolean): Promise<{ findings: string[]; bundled: boolean }> {
  const id = `${p.name}@${p.version}`;
  const out: string[] = [];
  if (p.ecosystem === 'cargo') {
    const e = s.index.get(id);
    if (e === undefined) out.push(`${label(p)}: not in the crates.io index`);
    else if (e.cksum !== p.digest) out.push(`${label(p)}: checksum ${p.digest} in Cargo.lock does not match crates.io ${e.cksum}`);
    return { findings: out, bundled: false };
  }
  if (p.bundled && p.bundler) {
    const b = p.bundler;
    const v = (await s.npm.doc(b.name))?.versions.get(b.version);
    const ok = v?.bundles === true ? b.child in v.deps : (v?.bundles?.includes(b.child) ?? false);
    if (ok) return { findings: out, bundled: true };
    out.push(`${label(p)}: ${b.name}@${b.version} does not bundle ${b.child} in the registry; treated as not bundled`);
  }
  if (!isChanged && inCi()) return { findings: out, bundled: false };
  const doc = s.npm.cachedIntegrity(p.name, p.version) === undefined ? await s.npm.doc(p.name) : undefined;
  const want = doc === undefined ? s.npm.cachedIntegrity(p.name, p.version) : doc?.versions.get(p.version)?.integrity;
  const known = doc === undefined || doc?.versions.has(p.version) === true;
  if (!known) return { findings: [...out, `${label(p)}: not in the npm registry`], bundled: false };
  if (p.digest === undefined) out.push(`${label(p)}: no sha512 integrity in package-lock.json`);
  if (want === undefined) out.push(`${label(p)}: registry has no sha512 integrity`);
  else if (p.digest !== undefined && p.digest !== want) out.push(`${label(p)}: integrity ${p.digest} does not match registry ${want}`);
  return { findings: out, bundled: false };
}

// An exact pin of `p` in release `q`'s dependencies.
function pins(s: State, q: Locked, p: Locked): boolean {
  if (q.ecosystem !== p.ecosystem) return false;
  if (q.ecosystem === 'npm') {
    const spec = q.deps?.[p.name];
    return spec === p.version || spec === `=${p.version}`;
  }
  return (s.index.get(`${q.name}@${q.version}`)?.deps ?? []).some((d) => d.name === p.name && d.req.replace(/\s/g, '') === `=${p.version}`);
}

async function suggest(s: State, f: Facts, p: Locked, load: (pkgs: Pkg[]) => Promise<void>): Promise<string> {
  const none = `${label(p)}: no passing version found`;
  if (p.bundled) return none;
  const all = p.ecosystem === 'cargo' ? (await s.crates.doc(p.name))?.versions : (await s.npm.doc(p.name))?.versions;
  if (!all) return none;
  const cands: Pkg[] = candidates(p.version, all.keys()).map((version) => ({ ecosystem: p.ecosystem, name: p.name, version }));
  await queryVulns(cands, s.vulns);
  await load(cands);
  const doc = p.ecosystem === 'npm' ? await s.npm.doc(p.name) : null;
  for (const c of cands) {
    const cp = { ...c, installScript: doc?.versions.get(c.version)?.installScript };
    const res = s.baseKeys.has(key(cp)) ? unchanged(cp, f) : changed(cp, f, await fixRelease(cp, f));
    if (res.findings.length === 0) return `${label(p)}: try ${p.name}@${c.version}`;
  }
  return none;
}

async function rule5(s: State, now: number, baseNames: Set<string>): Promise<Finding[]> {
  const out: Finding[] = [];
  const ex = excepted(s.cfg, now);
  const advice = `needs ${NEW_MIN_AGE_DAYS} days and ${NEW_MIN_DOWNLOADS.toLocaleString('en-US')}; write the code in the project or choose an established package`;
  const check = (eco: 'npm' | 'cargo', name: string, created: string | undefined, downloads: number | null | undefined, unit: string) => {
    const versions = s.cur.filter((p) => p.ecosystem === eco && p.name === name);
    if (versions.some((p) => ex('new', p))) return;
    const tag = eco === 'cargo' ? `${name} (crate)` : name;
    if (created === undefined || downloads === null || downloads === undefined) {
      out.push({ rule: 5, text: `${tag}: new dependency not found in the registry; ${advice}` });
      return;
    }
    const age = Math.floor((now - Date.parse(created)) / DAY_MS);
    if (age < NEW_MIN_AGE_DAYS || downloads < NEW_MIN_DOWNLOADS) {
      out.push({ rule: 5, text: `${tag}: new dependency first published ${age} days ago with ${downloads} ${unit}; ${advice}` });
    }
  };
  if (existsSync(join(s.root, 'package.json'))) {
    for (const name of npmlock.declared(s.root).filter((n) => !baseNames.has(`npm:${n}`))) {
      const created = s.npm.cachedCreated(name) ?? (await s.npm.doc(name))?.created;
      check('npm', name, created, await weeklyDownloads(name), 'downloads last week');
    }
  }
  if (existsSync(join(s.root, 'Cargo.toml'))) {
    for (const name of cargo.declared(s.root).filter((n) => !baseNames.has(`cargo:${n}`))) {
      const doc = await s.crates.doc(name);
      check('cargo', name, doc?.created, doc?.downloads, 'recent downloads');
    }
  }
  return out;
}

export async function audit(root: string, opts: { changedOnly?: boolean; now?: number } = {}): Promise<number> {
  const now = opts.now ?? Date.now();
  let rev: string | null;
  try {
    rev = baseRev(root);
  } catch (e) {
    console.error(`deps: ${(e as Error).message}`);
    return 1;
  }
  if (opts.changedOnly) {
    const files = changedDependencyFiles(root, rev);
    if (files !== 'all' && files.length === 0) {
      console.log('deps: no dependency changes');
      return 0;
    }
  }
  const checked = check(root);
  if (!checked.manifest || checked.errors.length) return report(checked);
  const hasNpm = existsSync(join(root, 'package.json'));
  const hasCargo = existsSync(join(root, 'Cargo.toml'));
  const cur = [...(hasNpm ? npmlock.locked(root) : []), ...(hasCargo ? cargo.locked(root) : [])].sort((a, b) =>
    key(a).localeCompare(key(b)),
  );
  const base = [
    ...((hasNpm ? npmlock.lockedText(baseFile(root, rev, 'package-lock.json')) : null) ?? []),
    ...((hasCargo ? cargo.lockedText(baseFile(root, rev, 'Cargo.lock')) : null) ?? []),
  ];
  const inUse = new Map<string, Locked[]>();
  for (const b of base) inUse.set(nameKey(b), [...(inUse.get(nameKey(b)) ?? []), b]);
  const s: State = {
    root,
    cfg: loadConfig(root),
    cur,
    baseKeys: new Set(base.map(key)),
    inUse,
    npm: new NpmRegistry(root),
    crates: new CratesApi(root),
    index: new Map(),
    vulns: new Map(),
  };
  const isChanged = (p: Locked) => !s.baseKeys.has(key(p));
  const lines: string[] = [];
  const warnings: string[] = [];
  let failed = false;
  try {
    const changedPkgs = cur.filter(isChanged);
    await queryVulns([...cur, ...changedPkgs.flatMap((p) => inUse.get(nameKey(p)) ?? [])], s.vulns);
    const cargoPkgs = cur.filter((p) => p.ecosystem === 'cargo');
    if (cargoPkgs.length) s.index = await indexEntries(cargoPkgs);
    const times = new Map<string, string | undefined>();
    const attested = new Map<string, boolean | undefined>();
    const load = (pkgs: Pkg[]) => loadFacts(s, pkgs, times, attested);
    await s.npm.load(
      changedPkgs
        .filter((p) => p.ecosystem === 'npm' && !p.bundled && s.npm.cachedTime(p.name, p.version) === undefined)
        .map((p) => p.name),
    );
    await load(changedPkgs.filter((p) => !p.bundled));
    await load(changedPkgs.flatMap((p) => (p.ecosystem === 'npm' ? (inUse.get(nameKey(p)) ?? []) : [])));
    const f = facts(s, now, times, attested);

    const fixed: Locked[] = [];
    for (const p of changedPkgs) {
      if (f.inUse(p).some((u) => f.vulns(u).length > 0)) {
        await prefetch(f.inUse(p).flatMap((u) => f.vulns(u)));
        if (await fixRelease(p, f)) fixed.push(p);
      }
    }
    for (const p of cur) {
      const ch = isChanged(p);
      const r1 = await rule1(s, p, ch);
      for (const t of r1.findings) lines.push(`rule 1: ${t}`);
      failed ||= r1.findings.length > 0;
      if (!ch) {
        const r = unchanged(p, f);
        warnings.push(...r.warnings);
        for (const x of r.findings) lines.push(`rule ${x.rule}: ${x.text}`);
        failed ||= r.findings.length > 0;
        continue;
      }
      const exempt = fixed.includes(p) || (f.inUse(p).length > 0 && fixed.some((q) => q !== p && pins(s, q, p)));
      if (!r1.bundled && p.bundled) await load([p]);
      const r = changed(p, f, exempt, r1.bundled);
      warnings.push(...r.warnings);
      for (const x of r.findings) lines.push(`rule ${x.rule}: ${x.text}`);
      if (r.findings.length) {
        failed = true;
        lines.push(await suggest(s, f, p, load));
      }
    }
    const r5 = await rule5(s, now, new Set(base.map(nameKey)));
    for (const x of r5) lines.push(`rule ${x.rule}: ${x.text}`);
    failed ||= r5.length > 0;
    s.npm.save();
    s.crates.save();
  } catch (e) {
    if (!(e instanceof NetworkError)) throw e;
    console.error(`deps: audit: ${e.message}`);
    return 2;
  }
  for (const w of warnings) console.error(`deps: warning: ${w}`);
  if (failed) {
    for (const l of lines) console.error(`deps: ${l}`);
    console.error(`${POLICY} Exceptions need a reason and an expiry date.`);
    return 1;
  }
  console.log(`deps: audit ok (${cur.length} packages)`);
  return 0;
}
