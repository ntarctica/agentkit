// Managed by agentkit. Do not edit.
// `deps.ts audit`: rule 1 online (verify.ts), rules 2 to 4 per package (rules.ts), rule 5 for new direct
// dependencies (newdeps.ts), and a suggested older version for each package that fails rules 2 to 4.
// Changed: a lock entry with no identical entry for the same name and version in the base lockfile.
// Speed: npm documents are fetched for changed packages, for bundling ancestors, and outside CI for unchanged
// packages whose integrity is not cached yet. Under CI, unchanged packages get OSV only.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { baseFile, baseRev, changedDependencyFiles } from './base.ts';
import * as cargo from './cargo.ts';
import type { CheckResult, Locked } from './common.ts';
import { key, loadConfig, NetworkError, POLICY } from './common.ts';
import { symlinks, uncovered } from './coverage.ts';
import { CratesApi, indexEntries } from './crates.ts';
import type { State } from './facts.ts';
import { FactStore, nameKey, pins, suggest } from './facts.ts';
import { urgentHints } from './hints.ts';
import { rule5 } from './newdeps.ts';
import * as npmlock from './npmlock.ts';
import { NpmRegistry } from './npmreg.ts';
import { prefetch, queryVulns } from './osv.ts';
import { changed, fixRelease, unchanged } from './rules.ts';
import { rule1 } from './verify.ts';

// Key order does not matter when comparing a lock entry with the base entry.
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (typeof v === 'object' && v !== null) {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

export function check(root: string): CheckResult {
  const results = [npmlock.check(root), cargo.check(root)];
  // Coverage and symbolic links are checked whether or not the root has a manifest.
  const errors = [...symlinks(root), ...results.flatMap((r) => r.errors), ...uncovered(root)];
  return { errors, manifest: results.some((r) => r.manifest) || errors.length > 0 };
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
  const baseEntries = new Map<string, Set<string>>();
  for (const b of base) baseEntries.set(key(b), (baseEntries.get(key(b)) ?? new Set()).add(stable(b.raw)));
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
  const isChanged = (p: Locked) => !baseEntries.get(key(p))?.has(stable(p.raw));
  const lines: string[] = [];
  const warnings: string[] = [];
  const hints: string[] = [];
  let failed = false;
  try {
    const changedPkgs = cur.filter(isChanged);
    await queryVulns([...cur, ...changedPkgs.flatMap((p) => inUse.get(nameKey(p)) ?? [])], s.vulns);
    const cargoPkgs = cur.filter((p) => p.ecosystem === 'cargo');
    if (cargoPkgs.length) s.index = await indexEntries(cargoPkgs);
    const store = new FactStore(s);
    await s.npm.load(
      changedPkgs.filter((p) => p.ecosystem === 'npm' && !p.bundled && !s.npm.hasVersion(p.name, p.version)).map((p) => p.name),
    );
    await store.load(changedPkgs.filter((p) => !p.bundled));
    await store.load(changedPkgs.flatMap((p) => (p.ecosystem === 'npm' ? (inUse.get(nameKey(p)) ?? []) : [])));
    const f = store.facts(now);

    const fixed: Locked[] = [];
    for (const p of changedPkgs) {
      // A bundled entry is not compared with the registry, so its pins are only the lockfile's word.
      if (!p.bundled && f.inUse(p).some((u) => f.vulns(u).length > 0)) {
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
      if (!r1.bundled && p.bundled) await store.load([p]);
      const r = changed(p, f, exempt, r1.bundled);
      warnings.push(...r.warnings);
      for (const x of r.findings) lines.push(`rule ${x.rule}: ${x.text}`);
      if (r.findings.length) {
        failed = true;
        lines.push(await suggest(store, f, p));
      }
    }
    hints.push(
      ...(await urgentHints(
        s,
        cur.filter((p) => p.ecosystem === 'npm' && !p.bundled && !isChanged(p)),
        now,
      )),
    );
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
  // Entries that share a name and version give the same finding once.
  for (const w of new Set(warnings)) console.error(`deps: warning: ${w}`);
  for (const h of hints) console.error(`deps: hint: ${h}`);
  if (failed) {
    for (const l of new Set(lines)) console.error(`deps: ${l}`);
    console.error(`${POLICY} Exceptions need a reason and an expiry date.`);
    return 1;
  }
  console.log(`deps: audit ok (${cur.length} packages)`);
  return 0;
}
