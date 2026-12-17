// Managed by agentkit. Do not edit.
// A tracked package.json or Cargo.toml that declares dependencies but is neither the root nor covered by the
// root lockfile (npm workspaces and local packages; Cargo workspace members and in-repo path dependencies) is
// never audited. Test fixtures and node_modules are skipped; outside a git repository nothing is checked.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import * as cargo from './cargo.ts';
import { readJson } from './common.ts';
import type { Manifest } from './npm.ts';
import { FIELDS } from './npm.ts';
import type { Lockfile, RootManifest } from './npmlock.ts';
import { workspaces } from './npmlock.ts';
import { parseToml } from './toml.ts';

const SKIP = new Set(['node_modules', 'test', 'tests', 'fixtures', '__fixtures__']);

function tracked(root: string): string[] | null {
  try {
    const out = execFileSync('git', ['ls-files', '-z', '--cached', '--', '*package.json', '*Cargo.toml'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 256 * 1024 * 1024,
    });
    return out.split('\0').filter(Boolean);
  } catch {
    return null;
  }
}

const posixDir = (rel: string) => (rel === '.' ? '' : rel.split(sep).join('/'));

function npmCovered(root: string): Set<string> {
  const dirs = new Set<string>(['']);
  const pkg = readJson<RootManifest>(join(root, 'package.json'), root);
  if (pkg !== null) for (const w of workspaces(root, pkg)) dirs.add(w.dir);
  const lock = readJson<Lockfile>(join(root, 'package-lock.json'), root);
  for (const key of Object.keys(lock?.packages ?? {})) if (!key.split('/').includes('node_modules')) dirs.add(key);
  return dirs;
}

function cargoCovered(root: string): Set<string> {
  const dirs = new Set<string>(['']);
  for (const m of cargo.localManifests(root)) dirs.add(posixDir(relative(root, dirname(m))));
  return dirs;
}

function declares(root: string, rel: string): boolean {
  try {
    if (rel.endsWith('package.json')) {
      const m = readJson<Manifest>(join(root, rel), root) ?? {};
      return FIELDS.some((f) => Object.keys(m[f] ?? {}).length > 0);
    }
    const abs = join(root, rel);
    return cargo.depsOf(root, dirname(abs), parseToml(readFileSync(abs, 'utf8'))).length > 0;
  } catch {
    return true; // unparseable: report it rather than skip it
  }
}

export function uncovered(root: string): string[] {
  const files = tracked(root);
  if (files === null) return [];
  const candidates = files.filter((f) => {
    const parts = f.split('/');
    const name = parts[parts.length - 1];
    if (name !== 'package.json' && name !== 'Cargo.toml') return false;
    return parts.length > 1 && !parts.slice(0, -1).some((p) => SKIP.has(p));
  });
  if (candidates.length === 0) return [];
  let npmDirs: Set<string> | null = null;
  let cargoDirs: Set<string> | null = null;
  const errors: string[] = [];
  for (const rel of candidates) {
    const dir = posixDir(dirname(rel));
    const npm = rel.endsWith('package.json');
    if (npm) npmDirs ??= npmCovered(root);
    else cargoDirs ??= cargoCovered(resolve(root));
    if ((npm ? npmDirs : cargoDirs)?.has(dir)) continue;
    if (declares(root, rel)) errors.push(`${rel}: not covered by the root lockfile; add it to the workspace`);
  }
  return errors;
}
