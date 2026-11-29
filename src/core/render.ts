import { execFile } from 'node:child_process';
import { readdir, readFile, realpath } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { KIT_DIR, PKG_ROOT } from '../paths.ts';
import { readOptional } from './lock.ts';

const exec = promisify(execFile);

export type FileMode = 0o644 | 0o755;
export interface Output {
  content: string;
  mode: FileMode;
}
export interface KitInfo {
  version: string;
  sha: string;
}

export const TOOLS = ['claude', 'codex'] as const;
export type Tool = (typeof TOOLS)[number];
export const STUB_MARKER = 'agentkit: unimplemented';
export const CONFIG_PATH = '.agentkit/config.json';
export const PROJECT_PATH = '.agentkit/project.md';

// Single pass: substituted values are not rescanned. Unknown keys stay as written.
export function substitute(text: string, vars: Record<string, string>): string {
  return text.replace(/\{\{([a-z0-9.]+)\}\}/g, (m, k: string) => vars[k] ?? m);
}

// npm records the resolved commit of a git dependency in node_modules/.package-lock.json.
// An installed copy has no .git, and `git rev-parse` there would report the host project.
async function npmResolvedSha(pkgRoot: string): Promise<string | null> {
  let nm = dirname(pkgRoot);
  while (nm !== dirname(nm) && !nm.endsWith(`${sep}node_modules`)) nm = dirname(nm);
  const raw = await readOptional(join(nm, '.package-lock.json'));
  if (raw === null) return null;
  try {
    const key = `node_modules/${relative(nm, pkgRoot).split(sep).join('/')}`;
    const resolved: unknown = JSON.parse(raw).packages?.[key]?.resolved;
    return (typeof resolved === 'string' && /#([0-9a-f]{40})$/.exec(resolved)?.[1]) || null;
  } catch {
    return null;
  }
}

async function kitSha(kitDir: string): Promise<string> {
  try {
    const real = await realpath(kitDir);
    if (real.split(sep).includes('node_modules')) return (await npmResolvedSha(dirname(real))) ?? 'unknown';
    const { stdout } = await exec('git', ['rev-parse', 'HEAD'], { cwd: real });
    return stdout.trim() || 'unknown';
  } catch {
    return 'unknown';
  }
}

export async function kitInfo(kitDir: string = KIT_DIR): Promise<KitInfo> {
  const pkg = JSON.parse(await readFile(join(PKG_ROOT, 'package.json'), 'utf8'));
  return { version: String(pkg.version), sha: await kitSha(kitDir) };
}

// Missing config enables every tool.
export async function readTools(dir: string): Promise<Tool[]> {
  const raw = await readOptional(join(dir, CONFIG_PATH));
  if (raw === null) return [...TOOLS];
  let cfg: { tools?: unknown };
  try {
    cfg = JSON.parse(raw);
  } catch {
    throw new Error(`${CONFIG_PATH}: invalid JSON`);
  }
  if (cfg.tools === undefined) return [...TOOLS];
  if (!Array.isArray(cfg.tools)) throw new Error(`${CONFIG_PATH}: "tools" must be an array`);
  for (const t of cfg.tools) {
    if (!TOOLS.includes(t)) throw new Error(`${CONFIG_PATH}: unknown tool ${JSON.stringify(t)}; expected ${TOOLS.join(', ')}`);
  }
  return TOOLS.filter((t) => (cfg.tools as unknown[]).includes(t));
}

async function listFiles(dir: string, ext: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && e.name.endsWith(ext))
    .map((e) => e.name)
    .sort();
}

// Managed outputs for one project: relative path -> content and mode.
export async function render(dir: string, kitDir: string = KIT_DIR): Promise<Map<string, Output>> {
  const kit = (rel: string) => readFile(join(kitDir, rel), 'utf8');
  const info = await kitInfo(kitDir);
  const tools = await readTools(dir);
  const vars: Record<string, string> = {
    'kit.version': info.version,
    'kit.sha': info.sha,
    'kit.sha7': info.sha.slice(0, 7),
    // Unpinned when the kit commit is unknown; `#unknown` would not resolve.
    'kit.ref': info.sha === 'unknown' ? '' : `#${info.sha}`,
    project: ((await readOptional(join(dir, PROJECT_PATH))) ?? '').trim(),
  };

  const out = new Map<string, Output>();
  const put = (path: string, content: string, mode: FileMode = 0o644) => out.set(path, { content, mode });

  put('AGENTS.md', `${substitute(await kit('core/AGENTS.md'), vars).trimEnd()}\n`);
  put('.agentkit/.gitignore', await kit('core/gitignore'));

  for (const file of await listFiles(join(kitDir, 'workflows'), '.md')) {
    const name = file.slice(0, -'.md'.length);
    const content = await kit(`workflows/${file}`);
    put(`.agentkit/workflows/${file}`, content);
    if (tools.includes('claude')) put(`.claude/skills/${name}/SKILL.md`, content);
    if (tools.includes('codex')) put(`.agents/skills/${name}/SKILL.md`, content);
  }

  if (tools.includes('claude')) {
    const overlay = await readOptional(join(dir, '.agentkit/overlays/claude.md'));
    const base = `@AGENTS.md\n\n${await kit('overlays/claude.md')}`;
    put('CLAUDE.md', overlay === null ? base : `${base.trimEnd()}\n\n${overlay.trimEnd()}\n`);
    put('.claude/settings.json', await kit('claude/settings.json'));
  }

  for (const file of await listFiles(join(kitDir, 'bin'), '.ts')) put(`.agentkit/bin/${file}`, await kit(`bin/${file}`));
  // ESM regardless of the project's package.json; avoids Node's module-type reparse warning on every hook call.
  put('.agentkit/bin/package.json', '{ "type": "module" }\n');
  put('.agentkit/hooks/pre-bash.sh', await kit('hooks/pre-bash.sh'), 0o755);
  put('.agentkit/hooks/pre-edit.sh', await kit('hooks/pre-edit.sh'), 0o755);
  put('.agentkit/hooks/post-edit.sh', await kit('hooks/post-edit.sh'), 0o755);
  put('.agentkit/hooks/stop-gate.sh', await kit('hooks/stop-gate.sh'), 0o755);
  put('.githooks/pre-commit', await kit('hooks/pre-commit'), 0o755);
  put('.githooks/pre-push', await kit('hooks/pre-push'), 0o755);

  put('.github/workflows/agentkit.yml', substitute(await kit('ci/agentkit.yml'), vars));
  put('.github/ISSUE_TEMPLATE/brief.md', await kit('github/ISSUE_TEMPLATE/brief.md'));
  put('.github/pull_request_template.md', await kit('github/pull_request_template.md'));

  put('.vale.ini', await kit('vale/vale.ini'));
  for (const file of await listFiles(join(kitDir, 'vale/Terse'), '.yml')) {
    put(`.agentkit/vale/Terse/${file}`, await kit(`vale/Terse/${file}`));
  }

  return out;
}
