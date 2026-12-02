import { execFile } from 'node:child_process';
import { chmod, mkdir, readdir, readFile, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { summary as archSummary } from '../arch/index.ts';
import { KIT_DIR } from '../paths.ts';
import type { DriftEntry, Lock, ProjectStatus, SyncOptions, SyncResult, Verb, VerbState } from '../types.ts';
import { VERBS } from '../types.ts';
import { LOCK_PATH, readLock, readOptional, sha256, stableJson } from './lock.ts';
import type { FileMode } from './render.ts';
import { CONFIG_PATH, kitInfo, PROJECT_PATH, render, STUB_MARKER, substitute } from './render.ts';

const execFileP = promisify(execFile);
const DEPS_SCRIPT = '.agentkit/bin/deps.ts';
const DEPS_CONFIG = '.agentkit/deps.json';
const SHAPE_SCRIPT = '.agentkit/bin/shape.ts';
const SHAPE_CONFIG = '.agentkit/shape.json';

const exists = (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  );

async function writeManaged(path: string, content: string, mode: FileMode): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, { mode });
  // writeFile applies mode only on creation.
  await chmod(path, mode);
}

// Remove directories left empty by an orphan removal, up to the project root.
async function pruneEmptyDirs(root: string, rel: string): Promise<void> {
  for (let d = dirname(rel); d !== '.' && d !== '/'; d = dirname(d)) {
    try {
      await rmdir(join(root, d));
    } catch {
      return;
    }
  }
}

// Project-owned files: created once, never listed in the lock, never touched by sync.
async function projectOwned(kitDir: string): Promise<Map<string, { content: string; mode: FileMode }>> {
  const stub = (rel: string) => readFile(join(kitDir, 'stubs', rel), 'utf8');
  const out = new Map<string, { content: string; mode: FileMode }>();
  out.set(PROJECT_PATH, { content: await stub('project.md'), mode: 0o644 });
  out.set(CONFIG_PATH, { content: await stub('config.json'), mode: 0o644 });
  const verb = await stub('verb');
  for (const v of VERBS) out.set(`verbs/${v}`, { content: substitute(verb, { verb: v }), mode: 0o755 });
  // Stack-independent: the audit verb works without project edits.
  out.set('verbs/audit', { content: await stub('audit'), mode: 0o755 });
  out.set('mise.toml', { content: await stub('mise.toml'), mode: 0o644 });
  out.set('.agentkit/pr.json', { content: await stub('pr.json'), mode: 0o644 });
  out.set('.devcontainer/devcontainer.json', { content: await stub('devcontainer.json'), mode: 0o644 });
  return out;
}

// `written` includes the project-owned files created by this call, followed by the sync result.
export async function init(dir: string, opts: SyncOptions = {}): Promise<SyncResult> {
  const root = resolve(dir);
  const created: string[] = [];
  for (const [rel, file] of await projectOwned(opts.kitDir ?? KIT_DIR)) {
    if (await exists(join(root, rel))) continue;
    created.push(rel);
    if (!opts.dryRun) await writeManaged(join(root, rel), file.content, file.mode);
  }
  if (!opts.dryRun && (await exists(join(root, '.git')))) {
    await new Promise<void>((done) => {
      execFile('git', ['config', 'core.hooksPath', '.githooks'], { cwd: root }, () => done());
    });
  }
  const result = await sync(root, opts);
  // The allowlist is seeded by the rendered deps.ts so its format has one implementation.
  if (!opts.dryRun && !(await exists(join(root, DEPS_CONFIG)))) {
    await execFileP(process.execPath, [join(root, DEPS_SCRIPT), 'init'], { cwd: root });
    created.push(DEPS_CONFIG);
  }
  if (!opts.dryRun && !(await exists(join(root, SHAPE_CONFIG)))) {
    await execFileP(process.execPath, [join(root, SHAPE_SCRIPT), 'init'], { cwd: root });
    created.push(SHAPE_CONFIG);
  }
  if (!opts.dryRun && (await exists(join(root, 'Cargo.toml'))) && !(await exists(join(root, 'clippy.toml')))) {
    await writeManaged(join(root, 'clippy.toml'), await readFile(join(opts.kitDir ?? KIT_DIR, 'stubs/clippy.toml'), 'utf8'), 0o644);
    created.push('clippy.toml');
  }
  return { ...result, written: [...created, ...result.written] };
}

export async function sync(dir: string, opts: SyncOptions = {}): Promise<SyncResult> {
  const root = resolve(dir);
  const kitDir = opts.kitDir ?? KIT_DIR;
  const old = await readLock(root);
  const rendered = await render(root, kitDir);
  const result: SyncResult = { written: [], removed: [], unchanged: [], conflicts: [] };
  const files: Record<string, string> = {};

  for (const [rel, out] of rendered) {
    const abs = join(root, rel);
    const want = sha256(out.content);
    files[rel] = want;
    const disk = await readOptional(abs);
    const have = disk === null ? null : sha256(disk);
    if (have === want) {
      result.unchanged.push(rel);
      const executable = ((await stat(abs)).mode & 0o100) !== 0;
      if (!opts.dryRun && executable !== (out.mode === 0o755)) await chmod(abs, out.mode);
      continue;
    }
    // A file with no lock entry predates agentkit; it is a local edit, not ours to overwrite.
    if (have !== null && have !== old?.files[rel] && !opts.force) {
      result.conflicts.push({ path: rel, kind: 'modified' });
      continue;
    }
    result.written.push(rel);
    if (!opts.dryRun) await writeManaged(abs, out.content, out.mode);
  }

  for (const [rel, locked] of Object.entries(old?.files ?? {})) {
    if (rendered.has(rel)) continue;
    const disk = await readOptional(join(root, rel));
    if (disk === null) continue;
    if (sha256(disk) !== locked && !opts.force) {
      // Stays in the lock so the orphan keeps being reported until resolved.
      files[rel] = locked;
      result.conflicts.push({ path: rel, kind: 'modified' });
      continue;
    }
    result.removed.push(rel);
    if (!opts.dryRun) {
      await rm(join(root, rel), { force: true });
      await pruneEmptyDirs(root, rel);
    }
  }

  if (!opts.dryRun) {
    const lock: Lock = { kit: await kitInfo(kitDir), config: opts.config ?? 'default', files };
    const text = stableJson(lock);
    if ((await readOptional(join(root, LOCK_PATH))) !== text) await writeManaged(join(root, LOCK_PATH), text, 0o644);
  }
  for (const list of [result.written, result.removed, result.unchanged]) list.sort();
  result.conflicts.sort((a, b) => a.path.localeCompare(b.path));
  return result;
}

export async function verify(dir: string, opts: Pick<SyncOptions, 'kitDir'> = {}): Promise<DriftEntry[]> {
  const root = resolve(dir);
  const lock = await readLock(root);
  const rendered = await render(root, opts.kitDir ?? KIT_DIR, { sha: lock?.kit.sha });
  const drift: DriftEntry[] = [];

  for (const [rel, out] of rendered) {
    const disk = await readOptional(join(root, rel));
    if (disk === null) {
      drift.push({ path: rel, kind: 'missing' });
      continue;
    }
    const have = sha256(disk);
    // Matching the current render is clean regardless of the lock entry.
    if (have === sha256(out.content)) continue;
    drift.push({ path: rel, kind: have === lock?.files[rel] ? 'stale' : 'modified' });
  }
  for (const rel of Object.keys(lock?.files ?? {})) {
    if (!rendered.has(rel) && (await exists(join(root, rel)))) drift.push({ path: rel, kind: 'orphaned' });
  }
  return drift.sort((a, b) => a.path.localeCompare(b.path));
}

async function verbState(root: string, verb: Verb): Promise<VerbState> {
  let content: string | null;
  try {
    content = await readOptional(join(root, 'verbs', verb));
  } catch {
    // Directory or unreadable file at the verb path.
    return 'missing';
  }
  if (content === null) return 'missing';
  return content.includes(STUB_MARKER) ? 'stub' : 'implemented';
}

// Text checks: a lint key counts as enabled when it appears in a clippy lints table of the root Cargo.toml.
async function lintWarnings(root: string): Promise<string[]> {
  const out: string[] = [];
  const cargo = await readOptional(join(root, 'Cargo.toml'));
  if (cargo !== null) {
    const enabled = new Set<string>();
    let inClippy = false;
    for (const raw of cargo.split('\n')) {
      const line = raw.trim();
      if (line.startsWith('[')) inClippy = /^\[(workspace\.)?lints\.clippy\]$/.test(line);
      else if (inClippy) enabled.add(line.split(/[\s=]/)[0] ?? '');
    }
    for (const lint of ['too_many_lines', 'cognitive_complexity']) {
      if (!enabled.has(lint)) out.push(`Cargo.toml: enable clippy::${lint} under [workspace.lints.clippy] or [lints.clippy]`);
    }
  }
  for (const name of ['biome.json', 'biome.jsonc']) {
    const biome = await readOptional(join(root, name));
    if (biome === null) continue;
    if (!biome.includes('noExcessiveCognitiveComplexity')) out.push(`${name}: set linter rule complexity/noExcessiveCognitiveComplexity`);
    break;
  }
  return out;
}

// Drift is computed only for managed projects; an unmanaged project reports none.
export async function status(dir: string): Promise<ProjectStatus> {
  const root = resolve(dir);
  const lock = await readLock(root);
  const drift = lock ? await verify(root) : [];
  const verbs = {} as Record<Verb, VerbState>;
  for (const v of VERBS) verbs[v] = await verbState(root, v);
  return {
    name: basename(root),
    path: root,
    managed: lock !== null,
    kitVersion: lock?.kit.version,
    kitSha: lock?.kit.sha,
    current: lock !== null && drift.length === 0,
    drift,
    verbs,
    architecture: await archSummary(root),
    lint: await lintWarnings(root),
  };
}

export async function discoverProjects(root: string): Promise<ProjectStatus[]> {
  const base = resolve(root);
  const entries = await readdir(base, { withFileTypes: true });
  const out: ProjectStatus[] = [];
  for (const e of entries) {
    const dir = join(base, e.name);
    try {
      // Follow symlinked project dirs.
      if (!e.isDirectory() && !(e.isSymbolicLink() && (await stat(dir)).isDirectory())) continue;
      if (await exists(join(dir, '.git'))) out.push(await status(dir));
    } catch {
      // Unreadable directory or corrupt lock/config: omit the project.
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
