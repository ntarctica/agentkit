// Managed by agentkit. Do not edit.
// Rule 1 online: the registry knows the release, its integrity or checksum matches, a bundle claim holds, and a
// changed lock entry says exactly what the registry says about that version (npmverify.ts; for Cargo, the
// dependency names of the Cargo.lock entry are ones its index entry declares).
import type { Locked } from './common.ts';
import { inCi } from './common.ts';
import type { State } from './facts.ts';
import { verifyEntry } from './npmverify.ts';
import { label } from './rules.ts';

function cargoRule1(s: State, p: Locked, isChanged: boolean): string[] {
  const out: string[] = [];
  const e = s.index.get(`${p.name}@${p.version}`);
  if (e === undefined) return [`${label(p)}: not in the crates.io index`];
  if (e.cksum !== p.digest) out.push(`${label(p)}: checksum ${p.digest} in Cargo.lock does not match crates.io ${e.cksum}`);
  if (isChanged) {
    // Cargo.lock omits the dev-dependencies of registry crates and optional ones not enabled: a subset.
    const declared = new Set(e.deps.filter((d) => d.kind !== 'dev').map((d) => d.name));
    for (const d of p.lockDeps ?? []) {
      if (!declared.has(d)) out.push(`${label(p)}: Cargo.lock lists dependency ${d}, which the crates.io index entry does not`);
    }
  }
  return out;
}

// Findings for one package, and whether it is a verified bundled entry (no registry release of its own).
export async function rule1(s: State, p: Locked, isChanged: boolean): Promise<{ findings: string[]; bundled: boolean }> {
  if (p.ecosystem === 'cargo') return { findings: cargoRule1(s, p, isChanged), bundled: false };
  const out: string[] = [];
  if (p.bundled && p.bundler) {
    const b = p.bundler;
    const v = await s.npm.version(b.name, b.version);
    const ok = v?.bundles === true ? b.child in v.deps : (v?.bundles?.includes(b.child) ?? false);
    if (ok) return { findings: out, bundled: true };
    out.push(`${label(p)}: ${b.name}@${b.version} does not bundle ${b.child} in the registry; treated as not bundled`);
  }
  if (!isChanged && inCi()) return { findings: out, bundled: false };
  // Outside CI the integrity cache is trusted. A changed entry is compared field by field, so its version
  // document is always read (from the version cache when present).
  const cachedIntegrity = s.npm.cachedIntegrity(p.name, p.version);
  const v = isChanged || cachedIntegrity === undefined ? await s.npm.version(p.name, p.version) : undefined;
  if ((isChanged || cachedIntegrity === undefined) && !v)
    return { findings: [...out, `${label(p)}: not in the npm registry`], bundled: false };
  const want = cachedIntegrity ?? v?.integrity;
  if (p.digest === undefined) out.push(`${label(p)}: no sha512 integrity in package-lock.json`);
  if (want === undefined) out.push(`${label(p)}: registry has no sha512 integrity`);
  else if (p.digest !== undefined && p.digest !== want) out.push(`${label(p)}: integrity ${p.digest} does not match registry ${want}`);
  if (isChanged && v && p.raw) out.push(...verifyEntry(label(p), p.name, p.raw, v.raw, v.installScript));
  return { findings: out, bundled: false };
}
