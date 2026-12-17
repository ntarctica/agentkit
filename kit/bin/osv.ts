// Managed by agentkit. Do not edit.
// OSV: advisory ids per package version (querybatch) and advisory documents (fixed versions).
import type { Ecosystem, Locked } from './common.ts';
import { fetchJson, key, NotFound, OSV_ECOSYSTEM, pool } from './common.ts';

const base = () => (process.env.AGENTKIT_OSV_URL ?? 'https://api.osv.dev').replace(/\/$/, '');

type Pkg = Pick<Locked, 'ecosystem' | 'name' | 'version'>;

// eco:name@version -> advisory ids. Versions already in `into` are not queried again.
export async function queryVulns(pkgs: Pkg[], into = new Map<string, string[]>()): Promise<Map<string, string[]>> {
  const todo = [...new Map(pkgs.filter((p) => !into.has(key(p))).map((p) => [key(p), p])).values()];
  for (let i = 0; i < todo.length; i += 1000) {
    const batch = todo.slice(i, i + 1000);
    const body = JSON.stringify({
      queries: batch.map((p) => ({ package: { name: p.name, ecosystem: OSV_ECOSYSTEM[p.ecosystem] }, version: p.version })),
    });
    const res = (await fetchJson(`${base()}/v1/querybatch`, { method: 'POST', body, headers: { 'content-type': 'application/json' } })) as {
      results?: Array<{ vulns?: Array<{ id: string }> }>;
    };
    batch.forEach((p, j) => {
      into.set(key(p), res.results?.[j]?.vulns?.map((v) => v.id) ?? []);
    });
  }
  return into;
}

export interface Affected {
  ecosystem: string; // OSV ecosystem name: npm, crates.io
  name: string;
  fixed: string[]; // exact versions from `fixed` range events
}

const details = new Map<string, Promise<Affected[]>>();

// Affected packages of one advisory with their `fixed` events. Memoized per process.
export function advisory(id: string): Promise<Affected[]> {
  let p = details.get(id);
  if (p === undefined) {
    p = (async () => {
      let doc: {
        affected?: Array<{ package?: { name?: string; ecosystem?: string }; ranges?: Array<{ events?: Array<{ fixed?: string }> }> }>;
      };
      try {
        doc = (await fetchJson(`${base()}/v1/vulns/${encodeURIComponent(id)}`)) as typeof doc;
      } catch (e) {
        if (e instanceof NotFound) return [];
        throw e;
      }
      return (doc.affected ?? []).map((a) => ({
        ecosystem: String(a.package?.ecosystem ?? ''),
        name: String(a.package?.name ?? ''),
        fixed: (a.ranges ?? []).flatMap((r) => (r.events ?? []).flatMap((e) => (typeof e.fixed === 'string' ? [e.fixed] : []))),
      }));
    })();
    details.set(id, p);
  }
  return p;
}

// True when advisory `id` lists `version` as a `fixed` event for this exact package and ecosystem.
export async function fixes(id: string, ecosystem: Ecosystem, name: string, version: string): Promise<boolean> {
  return (await advisory(id)).some((a) => a.ecosystem === OSV_ECOSYSTEM[ecosystem] && a.name === name && a.fixed.includes(version));
}

export async function prefetch(ids: string[]): Promise<void> {
  await pool([...new Set(ids)], 8, async (id) => {
    await advisory(id);
  });
}
