// Managed by agentkit. Do not edit.
// crates.io: API documents (publish times, creation date, recent downloads) and sparse index entries
// (yank status, checksum, dependency requirements). Publish times are cached outside CI.
import type { Locked } from './common.ts';
import { fetchJson, fetchText, isRecord, Malformed, NotFound, pool, readCache, sleep, writeCache } from './common.ts';

export interface CrateDoc {
  created?: string;
  downloads?: number; // recent_downloads: the last 90 days
  versions: Map<string, string>; // version -> publish time
}

export interface IndexEntry {
  yanked: boolean;
  cksum: string; // sha256 of the .crate file
  deps: Array<{ name: string; req: string; kind: string }>; // real crate names; kind normal, build or dev
}

export function sparsePath(name: string): string {
  const n = name.toLowerCase();
  if (n.length === 1) return `1/${n}`;
  if (n.length === 2) return `2/${n}`;
  if (n.length === 3) return `3/${n[0]}/${n}`;
  return `${n.slice(0, 2)}/${n.slice(2, 4)}/${n}`;
}

// crates.io asks clients for at most one API request per second. Mirrors set via env are not throttled.
function apiInterval(base: string): number {
  if (process.env.AGENTKIT_CRATES_INTERVAL_MS) return Number(process.env.AGENTKIT_CRATES_INTERVAL_MS);
  return new URL(base).hostname === 'crates.io' ? 1000 : 0;
}

export class CratesApi {
  private readonly base = (process.env.AGENTKIT_CRATES_API ?? 'https://crates.io').replace(/\/$/, '');
  private readonly interval = apiInterval(this.base);
  private readonly docs = new Map<string, Promise<CrateDoc | null>>();
  private readonly times: Record<string, string>;
  private readonly root: string;
  private queue: Promise<unknown> = Promise.resolve();
  private requests = 0;
  private dirty = false;

  constructor(root: string) {
    this.root = root;
    this.times = readCache(root, 'crates-times.json');
  }

  // The API document, or null when crates.io does not know the name. Requests run one at a time.
  doc(name: string): Promise<CrateDoc | null> {
    let d = this.docs.get(name);
    if (d === undefined) {
      const next = this.queue.then(() => this.fetchDoc(name));
      this.queue = next.catch(() => undefined);
      d = next;
      this.docs.set(name, d);
    }
    return d;
  }

  private async fetchDoc(name: string): Promise<CrateDoc | null> {
    if (this.requests++ > 0 && this.interval > 0) await sleep(this.interval);
    let raw: { crate?: { created_at?: string; recent_downloads?: number }; versions?: Array<{ num: string; created_at: string }> };
    try {
      raw = (await fetchJson(`${this.base}/api/v1/crates/${encodeURIComponent(name)}`)) as typeof raw;
    } catch (e) {
      if (e instanceof NotFound) return null;
      throw e;
    }
    if (!isRecord(raw) || !isRecord(raw.crate) || !Array.isArray(raw.versions))
      throw new Malformed(`crates.io ${name}: malformed crate document`);
    const versions = new Map<string, string>();
    for (const v of raw.versions as unknown[]) {
      if (!isRecord(v) || typeof v.num !== 'string') throw new Malformed(`crates.io ${name}: malformed version entry`);
      // Dates are checked where they are used (serviceDate).
      versions.set(v.num, v.created_at as string);
      if (typeof v.created_at === 'string') this.times[`${name}@${v.num}`] ??= v.created_at;
    }
    this.dirty = true;
    const crate = raw.crate as { created_at?: unknown; recent_downloads?: unknown };
    return { created: crate.created_at as string | undefined, downloads: crate.recent_downloads as number | undefined, versions };
  }

  cachedTime = (name: string, version: string): string | undefined => this.times[`${name}@${version}`];

  async load(names: string[]): Promise<void> {
    for (const n of new Set(names)) await this.doc(n);
  }

  save(): void {
    if (this.dirty) writeCache(this.root, 'crates-times.json', this.times);
  }
}

// name@version -> sparse index entry. Fetched every run: a version can be yanked after it was published.
export async function indexEntries(pkgs: Locked[]): Promise<Map<string, IndexEntry>> {
  const base = (process.env.AGENTKIT_CRATES_INDEX ?? 'https://index.crates.io').replace(/\/$/, '');
  const out = new Map<string, IndexEntry>();
  await pool([...new Set(pkgs.map((p) => p.name))], 8, async (name) => {
    let text: string;
    try {
      text = await fetchText(`${base}/${sparsePath(name)}`);
    } catch (e) {
      if (e instanceof NotFound) return;
      throw e;
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      const e = JSON.parse(line) as {
        vers: string;
        yanked?: boolean;
        cksum?: string;
        deps?: Array<{ name: string; req: string; package?: string; kind?: string }>;
      };
      out.set(`${name}@${e.vers}`, {
        yanked: e.yanked === true,
        cksum: String(e.cksum ?? ''),
        deps: (e.deps ?? []).map((d) => ({ name: d.package ?? d.name, req: String(d.req), kind: d.kind ?? 'normal' })),
      });
    }
  });
  return out;
}
