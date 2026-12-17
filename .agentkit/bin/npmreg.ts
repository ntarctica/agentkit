// Managed by agentkit. Do not edit.
// npm registry: package documents (publish times, integrity, provenance, install scripts, bundles, creation
// date) and weekly downloads. Times, integrity and creation dates are immutable and cached outside CI.
import { fetchJson, NotFound, pool, readCache, writeCache } from './common.ts';
import { sha512 } from './npmlock.ts';

const REGISTRY = 'https://registry.npmjs.org';
const DOWNLOADS = 'https://api.npmjs.org/downloads';

export interface NpmVersion {
  time?: string;
  integrity?: string;
  attested: boolean; // dist.attestations: published with provenance
  installScript: boolean;
  deps: Record<string, string>; // dependencies and optionalDependencies
  bundles?: string[] | true; // bundleDependencies or bundledDependencies
}

export interface NpmDoc {
  created?: string;
  versions: Map<string, NpmVersion>;
}

interface RawVersion {
  dist?: { integrity?: string; attestations?: unknown };
  hasInstallScript?: boolean;
  scripts?: Record<string, unknown>;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  bundleDependencies?: unknown;
  bundledDependencies?: unknown;
}

const INSTALL_SCRIPTS = ['preinstall', 'install', 'postinstall'];

function bundlesOf(v: RawVersion): string[] | true | undefined {
  const b = v.bundleDependencies ?? v.bundledDependencies;
  if (b === true) return true;
  return Array.isArray(b) ? b.map(String) : undefined;
}

export class NpmRegistry {
  private readonly base = (process.env.AGENTKIT_NPM_REGISTRY ?? REGISTRY).replace(/\/$/, '');
  private readonly docs = new Map<string, Promise<NpmDoc | null>>();
  private readonly times: Record<string, string>;
  private readonly integrity: Record<string, string>;
  private readonly created: Record<string, string>;
  private dirty = false;
  private readonly root: string;

  constructor(root: string) {
    this.root = root;
    this.times = readCache(root, 'npm-times.json');
    this.integrity = readCache(root, 'npm-integrity.json');
    this.created = readCache(root, 'npm-created.json');
  }

  // The package document, or null when the registry does not know the name. Fetched once per run.
  doc(name: string): Promise<NpmDoc | null> {
    let d = this.docs.get(name);
    if (d === undefined) {
      d = this.fetchDoc(name);
      this.docs.set(name, d);
    }
    return d;
  }

  private async fetchDoc(name: string): Promise<NpmDoc | null> {
    let raw: { time?: Record<string, string>; versions?: Record<string, RawVersion> };
    try {
      raw = (await fetchJson(`${this.base}/${name.replaceAll('/', '%2f')}`)) as typeof raw;
    } catch (e) {
      if (e instanceof NotFound) return null;
      throw e;
    }
    const versions = new Map<string, NpmVersion>();
    for (const [v, meta] of Object.entries(raw.versions ?? {})) {
      const scripts = meta.scripts ?? {};
      versions.set(v, {
        time: raw.time?.[v],
        integrity: sha512(meta.dist?.integrity),
        attested: meta.dist?.attestations !== undefined && meta.dist.attestations !== null,
        installScript: meta.hasInstallScript === true || INSTALL_SCRIPTS.some((s) => typeof scripts[s] === 'string'),
        deps: { ...(meta.dependencies ?? {}), ...(meta.optionalDependencies ?? {}) },
        bundles: bundlesOf(meta),
      });
    }
    for (const [v, m] of versions) {
      if (m.time) this.times[`${name}@${v}`] = m.time;
      if (m.integrity) this.integrity[`${name}@${v}`] = m.integrity;
    }
    const created = raw.time?.created;
    if (created) this.created[name] = created;
    this.dirty = true;
    return { created, versions };
  }

  // Fetch documents for `names` with at most 8 requests in flight.
  async load(names: string[]): Promise<void> {
    await pool([...new Set(names)], 8, async (n) => {
      await this.doc(n);
    });
  }

  cachedTime = (name: string, version: string): string | undefined => this.times[`${name}@${version}`];
  cachedIntegrity = (name: string, version: string): string | undefined => this.integrity[`${name}@${version}`];
  cachedCreated = (name: string): string | undefined => this.created[name];

  save(): void {
    if (!this.dirty) return;
    writeCache(this.root, 'npm-times.json', this.times);
    writeCache(this.root, 'npm-integrity.json', this.integrity);
    writeCache(this.root, 'npm-created.json', this.created);
  }
}

// Downloads in the last week; null when the API does not know the name.
export async function weeklyDownloads(name: string): Promise<number | null> {
  const base = (process.env.AGENTKIT_NPM_DOWNLOADS ?? DOWNLOADS).replace(/\/$/, '');
  try {
    const res = (await fetchJson(`${base}/point/last-week/${name}`)) as { downloads?: number };
    return typeof res.downloads === 'number' ? res.downloads : 0;
  } catch (e) {
    if (e instanceof NotFound) return null;
    throw e;
  }
}
