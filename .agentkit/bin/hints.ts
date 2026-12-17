// Managed by agentkit. Do not edit.
// Hint for an urgent fix: an advisory on an unchanged npm package is fixed by a release younger than the
// release-age setting, which npm's min-release-age would also hold back. The audit decides on the change.
import type { Locked } from './common.ts';
import { DAY_MS, serviceDate } from './common.ts';
import type { State } from './facts.ts';
import { advisory } from './osv.ts';
import { compare } from './rules.ts';

export async function urgentHints(s: State, unchangedNpm: Locked[], now: number): Promise<string[]> {
  const out = new Set<string>();
  for (const p of unchangedNpm) {
    for (const id of s.vulns.get(`npm:${p.name}@${p.version}`) ?? []) {
      if (id.startsWith('MAL-')) continue;
      const fixes = (await advisory(id))
        .filter((a) => a.ecosystem === 'npm' && a.name === p.name)
        .flatMap((a) => a.fixed)
        .filter((v) => compare(v, p.version) > 0)
        .sort(compare);
      const fix = fixes[0];
      if (fix === undefined) continue;
      const v = await s.npm.version(p.name, fix);
      if (!v) continue;
      const age = Math.floor((now - serviceDate(v.time, `npm registry ${p.name}@${fix} publish time`)) / DAY_MS);
      if (age >= s.cfg.minReleaseAgeDays) continue;
      out.add(
        `${p.name}@${p.version}: ${id} is fixed in ${p.name}@${fix}, published ${age} days ago; to take it: ` +
          `npm install ${p.name}@${fix} --package-lock-only --ignore-scripts --min-release-age=0, then verbs/audit`,
      );
    }
  }
  return [...out];
}
