// Managed by agentkit. Do not edit.
// Rule 5: a direct dependency whose name is not in the base lockfile was first published at least 90 days ago
// and has at least 10,000 downloads (npm: last week; crates.io: recent).
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import * as cargo from './cargo.ts';
import { DAY_MS, serviceCount, serviceDate } from './common.ts';
import type { State } from './facts.ts';
import { excepted } from './facts.ts';
import * as npmlock from './npmlock.ts';
import { weeklyDownloads } from './npmreg.ts';
import type { Finding } from './rules.ts';

const NEW_MIN_AGE_DAYS = 90;
const NEW_MIN_DOWNLOADS = 10_000;

export async function rule5(s: State, now: number, baseNames: Set<string>): Promise<Finding[]> {
  const out: Finding[] = [];
  const ex = excepted(s.cfg, now);
  const advice = `needs ${NEW_MIN_AGE_DAYS} days and ${NEW_MIN_DOWNLOADS.toLocaleString('en-US')}; write the code in the project or choose an established package`;
  // known false: the registry does not know the name. Otherwise the date and the count must parse.
  const check = (eco: 'npm' | 'cargo', name: string, known: boolean, created: unknown, downloads: unknown, unit: string) => {
    const versions = s.cur.filter((p) => p.ecosystem === eco && p.name === name);
    if (versions.some((p) => ex('new', p))) return;
    const tag = eco === 'cargo' ? `${name} (crate)` : name;
    if (!known) {
      out.push({ rule: 5, text: `${tag}: new dependency not found in the registry; ${advice}` });
      return;
    }
    const age = Math.floor((now - serviceDate(created, `${tag} creation date`)) / DAY_MS);
    if (age < NEW_MIN_AGE_DAYS || serviceCount(downloads, `${tag} downloads`) < NEW_MIN_DOWNLOADS) {
      out.push({ rule: 5, text: `${tag}: new dependency first published ${age} days ago with ${downloads} ${unit}; ${advice}` });
    }
  };
  if (existsSync(join(s.root, 'package.json'))) {
    for (const name of npmlock.declared(s.root).filter((n) => !baseNames.has(`npm:${n}`))) {
      const doc = s.npm.cachedCreated(name) === undefined ? await s.npm.doc(name) : undefined;
      const downloads = await weeklyDownloads(name);
      check('npm', name, doc !== null && downloads !== null, s.npm.cachedCreated(name) ?? doc?.created, downloads, 'downloads last week');
    }
  }
  if (existsSync(join(s.root, 'Cargo.toml'))) {
    for (const name of cargo.declared(s.root).filter((n) => !baseNames.has(`cargo:${n}`))) {
      const doc = await s.crates.doc(name);
      check('cargo', name, doc !== null, doc?.created, doc?.downloads, 'recent downloads');
    }
  }
  return out;
}
