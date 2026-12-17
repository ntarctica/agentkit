// Managed by agentkit. Do not edit.
// Dependency policy for npm and Cargo projects. Run with node (type stripping), no dependencies.
//   init   write .agentkit/deps.json defaults and, for npm projects, a .npmrc with min-release-age
//   check  offline: manifest deps are registry-only and present in the lockfile; lockfile entries resolve to
//          the official registry under their real name and carry a sha512 integrity or checksum
//   audit  check + rules 1 to 5 against the base lockfile (AGENTS.md, Dependencies). Network.
//          --changed: exit 0 when no dependency file differs from the base
//   guard  Claude Code PreToolUse hook: deny lockfile-changing installs that run scripts, non-registry
//          sources, global installs, and package runs of packages that are not installed
import { existsSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { audit, check, report } from './audit.ts';
import * as cargo from './cargo.ts';
import { CONFIG_REL, DEFAULT_CONFIG, writeJson } from './common.ts';
import { guard } from './guard.ts';
import * as npm from './npm.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

// Creates what is missing; never overwrites. Both files are project-owned.
function init(root: string): number {
  const written: string[] = [];
  if (!existsSync(join(root, CONFIG_REL))) {
    writeJson(join(root, CONFIG_REL), DEFAULT_CONFIG);
    written.push(CONFIG_REL);
  }
  if (existsSync(join(root, 'package.json')) && !existsSync(join(root, '.npmrc'))) {
    // npm 11.10+: resolve only versions older than this many days. Installs from the lockfile are unaffected.
    writeFileSync(join(root, '.npmrc'), `min-release-age=${DEFAULT_CONFIG.minReleaseAgeDays}\n`);
    written.push('.npmrc');
  }
  console.log(written.length ? `deps: wrote ${written.join(', ')}` : `deps: ${CONFIG_REL} exists; nothing to write`);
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
      return audit(ROOT, { changedOnly: process.argv.slice(3).includes('--changed') });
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
      console.error('usage: node .agentkit/bin/deps.ts init|check|audit [--changed]|guard');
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
