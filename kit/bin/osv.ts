// Managed by agentkit. Do not edit.
// OSV: advisory ids per package version (querybatch) and advisory documents (fixed versions).
import type { Ecosystem, Locked } from './common.ts';
import { fetchJson, isRecord, key, Malformed, OSV_ECOSYSTEM, pool } from './common.ts';

const base = () => (process.env.AGENTKIT_OSV_URL ?? 'https://api.osv.dev').replace(/\/$/, '');

type Pkg = Pick<Locked, 'ecosystem' | 'name' | 'version'>;

// Most pages one query may take before the answer counts as malformed.
const MAX_PAGES = 20;

type Query = { package: { name: string; ecosystem: string }; version: string; page_token?: string };

// One querybatch call: exactly one well-formed result per query, else Malformed.
async function batch(queries: Query[]): Promise<Array<{ ids: string[]; next?: string }>> {
  const body = JSON.stringify({ queries });
  const res = await fetchJson(`${base()}/v1/querybatch`, { method: 'POST', body, headers: { 'content-type': 'application/json' } });
  const results = isRecord(res) ? res.results : undefined;
  if (!Array.isArray(results)) throw new Malformed('OSV querybatch: no results array');
  if (results.length !== queries.length) throw new Malformed(`OSV querybatch: ${results.length} results for ${queries.length} queries`);
  return results.map((r, i) => {
    const what = `OSV querybatch result ${i}`;
    if (!isRecord(r)) throw new Malformed(`${what}: not an object`);
    const vulns = r.vulns ?? [];
    if (!Array.isArray(vulns) || !vulns.every((v) => isRecord(v) && typeof v.id === 'string'))
      throw new Malformed(`${what}: malformed vulns`);
    if (r.next_page_token !== undefined && typeof r.next_page_token !== 'string') throw new Malformed(`${what}: malformed next_page_token`);
    return { ids: vulns.map((v) => (v as { id: string }).id), next: r.next_page_token as string | undefined };
  });
}

// eco:name@version -> advisory ids. Versions already in `into` are not queried again. Pages are followed.
export async function queryVulns(pkgs: Pkg[], into = new Map<string, string[]>()): Promise<Map<string, string[]>> {
  const todo = [...new Map(pkgs.filter((p) => !into.has(key(p))).map((p) => [key(p), p])).values()];
  for (let i = 0; i < todo.length; i += 1000) {
    let pending = todo.slice(i, i + 1000).map((p) => ({
      p,
      q: { package: { name: p.name, ecosystem: OSV_ECOSYSTEM[p.ecosystem] }, version: p.version } as Query,
    }));
    const found = new Map<string, string[]>(pending.map(({ p }) => [key(p), []]));
    for (let page = 0; pending.length > 0; page++) {
      if (page >= MAX_PAGES) throw new Malformed(`OSV querybatch: paging did not end after ${MAX_PAGES} pages`);
      const results = await batch(pending.map(({ q }) => q));
      const next: typeof pending = [];
      results.forEach((r, j) => {
        const { p, q } = pending[j];
        found.get(key(p))?.push(...r.ids);
        if (r.next) next.push({ p, q: { ...q, page_token: r.next } });
      });
      pending = next;
    }
    for (const [k, ids] of found) into.set(k, [...new Set(ids)]);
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
      const doc = await fetchJson(`${base()}/v1/vulns/${encodeURIComponent(id)}`);
      const what = `OSV advisory ${id}`;
      if (!isRecord(doc) || !Array.isArray(doc.affected)) throw new Malformed(`${what}: no affected array`);
      return doc.affected.map((a) => {
        if (!isRecord(a)) throw new Malformed(`${what}: malformed affected entry`);
        const pkg = a.package;
        if (pkg !== undefined && !(isRecord(pkg) && typeof pkg.name === 'string' && typeof pkg.ecosystem === 'string')) {
          throw new Malformed(`${what}: malformed package`);
        }
        const ranges = a.ranges ?? [];
        if (!Array.isArray(ranges)) throw new Malformed(`${what}: malformed ranges`);
        const fixed: string[] = [];
        for (const r of ranges) {
          if (!isRecord(r) || !Array.isArray(r.events ?? [])) throw new Malformed(`${what}: malformed range`);
          for (const e of (r.events ?? []) as unknown[]) {
            if (!isRecord(e)) throw new Malformed(`${what}: malformed event`);
            if (e.fixed !== undefined) {
              if (typeof e.fixed !== 'string') throw new Malformed(`${what}: malformed fixed version`);
              fixed.push(e.fixed);
            }
          }
        }
        return { ecosystem: isRecord(pkg) ? String(pkg.ecosystem) : '', name: isRecord(pkg) ? String(pkg.name) : '', fixed };
      });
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
