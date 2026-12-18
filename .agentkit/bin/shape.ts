// Managed by agentkit. Do not edit.
// Code shape: files stay under the line limits in .agentkit/shape.json. Files already over a limit are recorded
// in a baseline; they may shrink but never grow. Run with node (type stripping), no dependencies.
//   init     write .agentkit/shape.json with default limits and a baseline of files already over them
//   check    fail on files over their limit and on baseline files that grew
//   tighten  lower baseline sizes to current ones and drop files now within their limit
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const CONFIG_REL = '.agentkit/shape.json';
const INIT_HINT = 'node .agentkit/bin/shape.ts init';

interface Exclude {
  path: string;
  reason: string;
}

interface ShapeConfig {
  maxLines: { source: number; test: number };
  include: string[];
  tests: string[];
  exclude: Exclude[];
  baseline: Record<string, number>;
}

const defaults = (): ShapeConfig => ({
  maxLines: { source: 500, test: 1000 },
  include: [
    '**/*.rs',
    '**/*.ts',
    '**/*.tsx',
    '**/*.jsx',
    '**/*.js',
    '**/*.mjs',
    '**/*.cjs',
    '**/*.mts',
    '**/*.cts',
    '**/*.py',
    '**/*.go',
    '**/*.swift',
  ],
  tests: ['**/test/**', '**/tests/**', '**/Tests/**', '**/*.test.*', '**/*.spec.*', '**/*_test.*', '**/*Tests.swift'],
  exclude: [],
  baseline: {},
});

// Path globs: `**` (any depth, including none), `*` (within a segment), `?` (one char).
// A pattern without wildcards matches that path and everything below it.
const globCache = new Map<string, RegExp>();

function compile(glob: string): RegExp {
  let re = '';
  const g = glob.replace(/^\.\//, '').replace(/\/+$/, '');
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*' && g[i + 1] === '*') {
      i++;
      if (g[i + 1] === '/') {
        i++;
        re += '(?:.*/)?';
      } else {
        re += '.*';
      }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  const literal = !/[*?]/.test(g);
  return new RegExp(`^${re}${literal ? '(?:/.*)?' : ''}$`);
}

function matches(path: string, glob: string): boolean {
  let re = globCache.get(glob);
  if (!re) {
    re = compile(glob);
    globCache.set(glob, re);
  }
  return re.test(path);
}

const matchesAny = (path: string, globs: readonly string[]): boolean => globs.some((g) => matches(path, g));

const isStringList = (v: unknown): v is string[] => Array.isArray(v) && v.every((n) => typeof n === 'string');
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

function loadConfig(root: string): ShapeConfig | null {
  const path = join(root, CONFIG_REL);
  if (!existsSync(path)) return null;
  let cfg: ShapeConfig;
  try {
    cfg = JSON.parse(readFileSync(path, 'utf8')) as ShapeConfig;
  } catch {
    throw new Error(`${CONFIG_REL}: invalid JSON`);
  }
  if (!Array.isArray(cfg.exclude)) throw new Error(`${CONFIG_REL}: exclude must be a list of {path, reason}`);
  for (const e of cfg.exclude) {
    if (typeof e?.path !== 'string' || e.path === '') throw new Error(`${CONFIG_REL}: every exclude entry needs a path`);
    if (typeof e.reason !== 'string' || e.reason.trim() === '') {
      throw new Error(`${CONFIG_REL}: exclude "${e.path}" needs a non-empty reason`);
    }
  }
  const base = cfg.baseline;
  const ok =
    isCount(cfg.maxLines?.source) &&
    isCount(cfg.maxLines?.test) &&
    isStringList(cfg.include) &&
    isStringList(cfg.tests) &&
    typeof base === 'object' &&
    base !== null &&
    Object.values(base).every(isCount);
  if (!ok) {
    throw new Error(
      `${CONFIG_REL}: expected {maxLines:{source,test}, include:string[], tests:string[], exclude:[{path,reason}], baseline:{path:number}}`,
    );
  }
  return cfg;
}

function writeConfig(root: string, cfg: ShapeConfig): void {
  const path = join(root, CONFIG_REL);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(cfg, null, 2)}\n`);
}

// Physical lines: CRLF, LF and lone CR each end one line, plus one for a final line without a terminator.
function countLines(path: string): number {
  const buf = readFileSync(path);
  let n = 0;
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b === 0x0a || (b === 0x0d && buf[i + 1] !== 0x0a)) n++;
  }
  const last = buf[buf.length - 1];
  if (buf.length > 0 && last !== 0x0a && last !== 0x0d) n++;
  return n;
}

function inGitRepo(root: string): boolean {
  try {
    return (
      execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim() === 'true'
    );
  } catch {
    return false;
  }
}

function trackedInHead(root: string): boolean {
  try {
    execFileSync('git', ['cat-file', '-e', `HEAD:${CONFIG_REL}`], { cwd: root, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const NOT_GIT = 'shape: not a git repository';
const TRACKED_MISSING = `shape: ${CONFIG_REL} is tracked but missing; restore it (git checkout -- ${CONFIG_REL})`;

// git prints paths with '/', so a backslash is part of a file name.
function listFiles(root: string): string[] {
  const out = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 });
  return [...new Set(out.split('\0').filter(Boolean))].sort();
}

function isRegularFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

const limitOf = (cfg: ShapeConfig, path: string): number => (matchesAny(path, cfg.tests) ? cfg.maxLines.test : cfg.maxLines.source);

// Counted files with their sizes: included, not excluded, present on disk.
function measure(root: string, cfg: ShapeConfig): Map<string, number> {
  const sizes = new Map<string, number>();
  const skip = cfg.exclude.map((e) => e.path);
  for (const p of listFiles(root)) {
    if (!matchesAny(p, cfg.include) || matchesAny(p, skip) || !isRegularFile(join(root, p))) continue;
    sizes.set(p, countLines(join(root, p)));
  }
  return sizes;
}

function init(root: string): number {
  if (existsSync(join(root, CONFIG_REL))) {
    console.error(`shape: ${CONFIG_REL} exists; edit it instead`);
    return 1;
  }
  const git = inGitRepo(root);
  if (git && trackedInHead(root)) {
    console.error(TRACKED_MISSING);
    return 1;
  }
  const cfg = defaults();
  if (!git) console.log(`${NOT_GIT}; wrote an empty baseline. Run init again after git init to record existing large files.`);
  else {
    for (const [p, n] of measure(root, cfg)) {
      if (n > limitOf(cfg, p)) cfg.baseline[p] = n;
    }
  }
  writeConfig(root, cfg);
  const recorded = Object.entries(cfg.baseline);
  console.log(`shape: wrote ${CONFIG_REL} (${recorded.length} files over their limit recorded)`);
  for (const [p, n] of recorded) console.log(`  ${p}: ${n} lines`);
  return 0;
}

function check(root: string): number {
  if (!inGitRepo(root)) {
    console.log(`${NOT_GIT}; skipped`);
    return 0;
  }
  const cfg = loadConfig(root);
  if (cfg === null) {
    if (trackedInHead(root)) {
      console.error(TRACKED_MISSING);
      return 1;
    }
    console.log(`no ${CONFIG_REL}; run: ${INIT_HINT}`);
    return 0;
  }
  const errors: string[] = [];
  let tighter = false;
  for (const [p, n] of measure(root, cfg)) {
    const limit = limitOf(cfg, p);
    const recorded = cfg.baseline[p];
    if (recorded === undefined) {
      if (n > limit) errors.push(`${p}: ${n} lines (limit ${limit}); split it`);
    } else if (n > recorded) {
      errors.push(`${p}: ${n} lines, recorded ${recorded}; it may not grow`);
    } else if (n < recorded) tighter = true;
  }
  if (errors.length > 0) {
    for (const e of errors) console.error(`shape: ${e}`);
    console.error(`Shape limits: ${CONFIG_REL}. Split the file; do not raise limits or the baseline.`);
    return 1;
  }
  console.log('shape: ok');
  if (tighter) console.log('run node .agentkit/bin/shape.ts tighten to record smaller sizes');
  return 0;
}

function tighten(root: string): number {
  if (!inGitRepo(root)) {
    console.log(`${NOT_GIT}; skipped`);
    return 0;
  }
  const cfg = loadConfig(root);
  if (cfg === null) {
    console.log(`no ${CONFIG_REL}; run: ${INIT_HINT}`);
    return 1;
  }
  const sizes = measure(root, cfg);
  const changes: string[] = [];
  for (const [p, recorded] of Object.entries(cfg.baseline)) {
    const n = sizes.get(p);
    if (n === undefined) {
      delete cfg.baseline[p];
      changes.push(`${p}: removed (file gone)`);
    } else if (n <= limitOf(cfg, p)) {
      delete cfg.baseline[p];
      changes.push(`${p}: removed (${n} lines, within limit)`);
    } else if (n < recorded) {
      cfg.baseline[p] = n;
      changes.push(`${p}: ${recorded} -> ${n}`);
    }
  }
  cfg.baseline = Object.fromEntries(Object.entries(cfg.baseline).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  writeConfig(root, cfg);
  console.log(changes.length ? changes.map((c) => `shape: ${c}`).join('\n') : 'shape: baseline unchanged');
  return 0;
}

function main(cmd: string | undefined): number {
  switch (cmd) {
    case 'init':
      return init(ROOT);
    case 'check':
      return check(ROOT);
    case 'tighten':
      return tighten(ROOT);
    default:
      console.error('usage: node .agentkit/bin/shape.ts init|check|tighten');
      return 2;
  }
}

try {
  process.exitCode = main(process.argv[2]);
} catch (e) {
  console.error(`shape: ${(e as Error).message}`);
  process.exitCode = 1;
}
