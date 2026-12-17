// Managed by agentkit. Do not edit.
// npm registry: package documents (publish times, integrity, provenance, install scripts, bundles, creation
// date) and weekly downloads. Times, integrity and creation dates are immutable and cached outside CI.
import { fetchJson, isRecord, Malformed, NotFound, pool, readCache, serviceCount, writeCache } from './common.ts';
import { sha512 } from './npmlock.ts';

const REGISTRY = 'https://registry.npmjs.org';
const DOWNLOADS = 'https://api.npmjs.org/downloads';

export interface NpmVersion {
  time?: string;
  integrity?: string;
  attested: boolean; // dist.attestations: published with provenance
  installScript: boolean; // derived as npm does: hasInstallScript, gypfile, or a pre/post/install script
  deps: Record<string, string>; // dependencies and optionalDependencies
  bundles?: string[] | true; // bundleDependencies or bundledDependencies
  raw: Record<string, unknown>; // the version document, for comparison with a lock entry
}

export interface NpmDoc {
  created?: string;
  versions: Map<string, NpmVersion>;
}

interface RawVersion {
  dist?: { integrity?: string; attestations?: unknown };
  hasInstallScript?: boolean;
  gypfile?: boolean;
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

// The fields of a version document that the audit reads; cached per version, since a published version's
// document does not change.
const KEEP = [
  'dependencies',
  'optionalDependencies',
  'peerDependencies',
  'peerDependenciesMeta',
  'bundleDependencies',
  'bundledDependencies',
  'acceptDependencies',
  'engines',
  'os',
  'cpu',
  'libc',
  'bin',
  'workspaces',
  '_hasShrinkwrap',
  'hasInstallScript',
  'gypfile',
] as const;

function keep(meta: RawVersion): Record<string, unknown> {
  const m = meta as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of KEEP) if (m[k] !== undefined) out[k] = m[k];
  const scripts = Object.fromEntries(Object.entries(meta.scripts ?? {}).filter(([k]) => INSTALL_SCRIPTS.includes(k)));
  if (Object.keys(scripts).length) out.scripts = scripts;
  out.dist = { integrity: meta.dist?.integrity, ...(meta.dist?.attestations ? { attestations: true } : {}) };
  return out;
}

function toVersion(meta: RawVersion, time: string | undefined): NpmVersion {
  const scripts = meta.scripts ?? {};
  return {
    time,
    integrity: sha512(meta.dist?.integrity),
    attested: meta.dist?.attestations !== undefined && meta.dist.attestations !== null,
    installScript: meta.hasInstallScript === true || meta.gypfile === true || INSTALL_SCRIPTS.some((k) => typeof scripts[k] === 'string'),
    deps: { ...(meta.dependencies ?? {}), ...(meta.optionalDependencies ?? {}) },
    bundles: bundlesOf(meta),
    raw: meta as Record<string, unknown>,
  };
}

export class NpmRegistry {
  private readonly base = (process.env.AGENTKIT_NPM_REGISTRY ?? REGISTRY).replace(/\/$/, '');
  private readonly docs = new Map<string, Promise<NpmDoc | null>>();
  private readonly times: Record<string, string>;
  private readonly integrity: Record<string, string>;
  private readonly created: Record<string, string>;
  private readonly versionCache: Record<string, RawVersion>;
  private dirty = false;
  private readonly root: string;

  constructor(root: string) {
    this.root = root;
    this.times = readCache(root, 'npm-times.json');
    this.integrity = readCache(root, 'npm-integrity.json');
    this.created = readCache(root, 'npm-created.json');
    this.versionCache = readCache(root, 'npm-versions.json') as unknown as Record<string, RawVersion>;
  }

  // One version: from the cache, else from the document (and then cached). Null: the registry does not know
  // the name; undefined: it does not know the version.
  async version(name: string, version: string): Promise<NpmVersion | null | undefined> {
    const id = `${name}@${version}`;
    const cached = this.versionCache[id];
    if (cached !== undefined && this.times[id] !== undefined) return toVersion(cached, this.times[id]);
    const doc = await this.doc(name);
    if (doc === null) return null;
    const v = doc.versions.get(version);
    if (v !== undefined) {
      this.versionCache[id] = keep(v.raw as RawVersion);
      this.dirty = true;
    }
    return v;
  }

  hasVersion = (name: string, version: string): boolean => {
    const id = `${name}@${version}`;
    return this.versionCache[id] !== undefined && this.times[id] !== undefined;
  };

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
    // Dates are checked where they are used (serviceDate); the shape is checked here.
    if (!isRecord(raw) || !isRecord(raw.versions) || (raw.time !== undefined && !isRecord(raw.time))) {
      throw new Malformed(`npm registry ${name}: malformed package document`);
    }
    for (const [v, meta] of Object.entries(raw.versions)) {
      if (!isRecord(meta)) throw new Malformed(`npm registry ${name}@${v}: malformed version document`);
    }
    const versions = new Map<string, NpmVersion>();
    for (const [v, meta] of Object.entries(raw.versions ?? {})) versions.set(v, toVersion(meta, raw.time?.[v]));
    // Cached values are immutable per version: a fetch fills gaps and never replaces an entry.
    for (const [v, m] of versions) {
      if (m.time) this.times[`${name}@${v}`] ??= m.time;
      if (m.integrity) this.integrity[`${name}@${v}`] ??= m.integrity;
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
    writeCache(this.root, 'npm-versions.json', this.versionCache as unknown as Record<string, string>);
  }
}

// Downloads in the last week; null when the API does not know the name.
export async function weeklyDownloads(name: string): Promise<number | null> {
  const base = (process.env.AGENTKIT_NPM_DOWNLOADS ?? DOWNLOADS).replace(/\/$/, '');
  try {
    const res = await fetchJson(`${base}/point/last-week/${name}`);
    return serviceCount(isRecord(res) ? res.downloads : undefined, `npm downloads ${name}`);
  } catch (e) {
    if (e instanceof NotFound) return null;
    throw e;
  }
}
