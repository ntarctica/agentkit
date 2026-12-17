// Managed by agentkit. Do not edit.
// Dependency policy for npm and Cargo projects. Run with node (type stripping), no dependencies.
//   init   write .agentkit/deps.json from package.json and Cargo.toml; add a missing cargo section
//   check  offline: manifest deps are allowlisted, registry-only, and present in the lockfile;
//          lockfile entries resolve to the official registry and carry a sha512 integrity or checksum
//   audit  check + known vulnerabilities (OSV) + minimum release age + yanked crates
//          + lockfile integrity and checksums match the registry
//   guard  Claude Code PreToolUse hook: deny installs, package runs and manifest edits outside the allowlist
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cargo from './cargo.ts';
import type { CheckResult, DepsConfig, Exception, Locked } from './common.ts';
import { CONFIG_REL, DAY_MS, key, loadConfig, NetworkError, osvVulns, POLICY, writeJson } from './common.ts';
import { guard } from './guard.ts';
import * as npm from './npm.ts';
import * as npmlock from './npmlock.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function init(root: string): number {
  const path = join(root, CONFIG_REL);
  const hasCargo = existsSync(join(root, 'Cargo.toml'));
  if (existsSync(path)) {
    const cfg = loadConfig(root) as DepsConfig;
    if (!hasCargo || cfg.cargo !== undefined) {
      console.error(`deps: ${CONFIG_REL} exists; edit it instead`);
      return 1;
    }
    const crates = cargo.seed(root);
    writeJson(path, { npm: cfg.npm, cargo: { allow: crates }, minReleaseAgeDays: cfg.minReleaseAgeDays, exceptions: cfg.exceptions });
    console.log(`deps: added cargo section to ${CONFIG_REL} (${crates.length} crates)`);
    return 0;
  }
  const cfg: DepsConfig = { npm: { allow: npm.seed(root) }, minReleaseAgeDays: 7, exceptions: [] };
  const out = hasCargo ? { npm: cfg.npm, cargo: { allow: cargo.seed(root) }, minReleaseAgeDays: 7, exceptions: [] } : cfg;
  writeJson(path, out);
  const crates = hasCargo ? `, ${out.cargo?.allow.length ?? 0} crates` : '';
  console.log(`deps: wrote ${CONFIG_REL} (${cfg.npm.allow.length} packages${crates})`);
  return 0;
}

function check(root: string): CheckResult {
  const cfg = loadConfig(root);
  const results = [npmlock.check(root, cfg), cargo.check(root, cfg)];
  return { errors: results.flatMap((r) => r.errors), manifest: results.some((r) => r.manifest) };
}

function report(result: CheckResult): number {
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

async function audit(root: string, now = Date.now()): Promise<number> {
  const checked = check(root);
  if (!checked.manifest || checked.errors.length) return report(checked);
  const cfg = loadConfig(root) as DepsConfig;
  const npmPkgs = existsSync(join(root, 'package.json')) ? npmlock.locked(root) : [];
  const cargoPkgs = existsSync(join(root, 'Cargo.toml')) ? cargo.locked(root) : [];
  const pkgs = [...npmPkgs, ...cargoPkgs].sort((a, b) => key(a).localeCompare(key(b)));

  const active = cfg.exceptions.filter((e) => Date.parse(e.expires) > now);
  const excepted = (kind: Exception['kind'], p: Locked, id?: string) =>
    active.some(
      (e) =>
        (e.ecosystem ?? 'npm') === p.ecosystem &&
        e.kind === kind &&
        e.package === p.name &&
        e.version === p.version &&
        (kind !== 'vuln' || e.id === id),
    );

  let vulns: Map<string, string[]>;
  let npmInfo: npmlock.RegistryInfo = { times: new Map(), integrity: new Map() };
  let crateTimes = new Map<string, string>();
  let index = new Map<string, cargo.IndexEntry>();
  try {
    vulns = await osvVulns(pkgs);
    if (npmPkgs.length) npmInfo = await npmlock.registryInfo(root, npmPkgs);
    if (cargoPkgs.length) {
      crateTimes = await cargo.publishTimes(root, cargoPkgs);
      index = await cargo.indexEntries(cargoPkgs);
    }
  } catch (e) {
    if (!(e instanceof NetworkError)) throw e;
    console.error(`deps: audit: ${e.message}`);
    return 2;
  }

  const findings: string[] = [];
  for (const p of pkgs) {
    const id = `${p.name}@${p.version}`;
    const label = p.ecosystem === 'cargo' ? `${id} (crate)` : id;
    for (const v of vulns.get(key(p)) ?? []) if (!excepted('vuln', p, v)) findings.push(`${label}: known vulnerability ${v}`);
    if (p.ecosystem === 'cargo') {
      const e = index.get(id);
      if (e === undefined) findings.push(`${label}: not in the crates.io index`);
      else {
        if (e.yanked && !excepted('yanked', p)) findings.push(`${label}: yanked from crates.io`);
        if (e.cksum !== p.digest) findings.push(`${label}: checksum ${p.digest} in Cargo.lock does not match crates.io ${e.cksum}`);
      }
    } else if (p.bundled) {
      continue; // shipped inside its parent's tarball: no registry entry of its own to compare or date
    } else {
      const want = npmInfo.integrity.get(id);
      if (want === undefined && !npmInfo.times.has(id)) {
        findings.push(`${label}: not in the npm registry`);
        continue;
      }
      if (p.digest === undefined) findings.push(`${label}: no sha512 integrity in package-lock.json`);
      if (want === undefined) findings.push(`${label}: registry has no sha512 integrity`);
      else if (p.digest !== undefined && p.digest !== want)
        findings.push(`${label}: integrity ${p.digest} does not match registry ${want}`);
    }
    const t = (p.ecosystem === 'cargo' ? crateTimes : npmInfo.times).get(id);
    if (t === undefined) {
      findings.push(`${label}: no publish time in registry`);
      continue;
    }
    const age = (now - Date.parse(t)) / DAY_MS;
    if (age < cfg.minReleaseAgeDays && !excepted('young', p)) {
      findings.push(`${label}: published ${Math.floor(age)} days ago; minReleaseAgeDays is ${cfg.minReleaseAgeDays}`);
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
    case 'list': {
      // Used by `agentkit eval`: declared registry dependencies of the project at argv[3], as JSON.
      const dir = resolve(process.argv[3] ?? ROOT);
      const npmNames = existsSync(join(dir, 'package.json')) ? npm.seed(dir) : [];
      const crates = existsSync(join(dir, 'Cargo.toml')) ? cargo.seed(dir) : [];
      console.log(JSON.stringify({ npm: npmNames, cargo: crates }));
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
