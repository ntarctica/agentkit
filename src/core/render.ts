import { execFile } from 'node:child_process';
import { readdir, readFile, realpath } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { ALWAYS_HIGH, YOLO_PROTECTED, yoloKeep } from '../github/policy.ts';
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
export const PR_CONFIG_PATH = '.agentkit/pr.json';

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
    // Pin to the last commit shared with origin/main: branch commits disappear when a PR is squash-merged.
    const base = await exec('git', ['merge-base', 'HEAD', 'origin/main'], { cwd: real }).catch(() => null);
    if (base?.stdout.trim()) return base.stdout.trim();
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

export const MAX_CONTRACT_SHARDS = 16;

// "ci": {"contractShards": N} splits verbs/contract into N parallel CI jobs. Missing means 1.
export async function readContractShards(dir: string): Promise<number> {
  const raw = await readOptional(join(dir, CONFIG_PATH));
  if (raw === null) return 1;
  let cfg: { ci?: { contractShards?: unknown } };
  try {
    cfg = JSON.parse(raw);
  } catch {
    throw new Error(`${CONFIG_PATH}: invalid JSON`);
  }
  if (cfg.ci === undefined) return 1;
  if (!cfg.ci || typeof cfg.ci !== 'object' || Array.isArray(cfg.ci)) throw new Error(`${CONFIG_PATH}: "ci" must be an object`);
  const unknown = Object.keys(cfg.ci).filter((k) => k !== 'contractShards');
  if (unknown.length) throw new Error(`${CONFIG_PATH}: unknown key "ci.${unknown[0]}"; expected ci.contractShards`);
  const n = cfg.ci.contractShards;
  if (n === undefined) return 1;
  if (!Number.isInteger(n) || (n as number) < 1 || (n as number) > MAX_CONTRACT_SHARDS) {
    throw new Error(`${CONFIG_PATH}: "ci.contractShards" must be an integer from 1 to ${MAX_CONTRACT_SHARDS}`);
  }
  return n as number;
}

async function listFiles(dir: string, ext: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && e.name.endsWith(ext))
    .map((e) => e.name)
    .sort();
}

// When .agentkit/pr.json names the agent's GitHub App, the agent's commits carry the bot identity;
// a human's own terminal commits are unaffected because this env only applies inside Claude Code.
async function claudeSettings(dir: string, template: string): Promise<string> {
  let bot: { slug?: string; userId?: number } | undefined;
  try {
    bot = (JSON.parse((await readOptional(join(dir, PR_CONFIG_PATH))) ?? '{}') as { bot?: typeof bot }).bot;
  } catch {
    bot = undefined;
  }
  const settings = JSON.parse(template) as Record<string, unknown>;
  if (bot?.slug) {
    const name = `${bot.slug}[bot]`;
    const email = `${bot.userId ? `${bot.userId}+` : ''}${name}@users.noreply.github.com`;
    settings.env = {
      ...(settings.env as object),
      GIT_AUTHOR_NAME: name,
      GIT_AUTHOR_EMAIL: email,
      GIT_COMMITTER_NAME: name,
      GIT_COMMITTER_EMAIL: email,
    };
  }
  return `${JSON.stringify(settings, null, 2)}\n`;
}

// Claude Code subagents for delegated implementation; one shared body (kit/claude/implementer.md), three model
// tiers. Aliases, not model IDs, so the tiers follow new model releases.
const IMPLEMENTERS = [
  {
    name: 'implementer',
    model: 'sonnet',
    description: 'Implements one slice of an approved design from a slice brief. The default tier for execute work.',
  },
  {
    name: 'implementer-deep',
    model: 'opus',
    description:
      'Implements a slice that touches locking, concurrency, migrations, auth, security or protected paths, or one implementer reported blocked: capability.',
  },
  {
    name: 'implementer-max',
    model: 'fable',
    description:
      'Implements a slice that implementer-deep reported blocked: capability. At most once per slice; after it, a person decides.',
  },
];

// CODEOWNERS for the protected harness and policy paths when pr.json names owners. Other high-risk paths are
// left to pr-policy, which runs from the base branch; covering them here would block yolo-mode merges.
// Patterns use CODEOWNERS (gitignore) form: a pattern not starting with `**/` is anchored at the repository root.
async function codeOwners(dir: string): Promise<string | null> {
  let cfg: { owners?: string[]; yolo?: unknown };
  try {
    cfg = JSON.parse((await readOptional(join(dir, PR_CONFIG_PATH))) ?? '{}');
  } catch {
    return null;
  }
  const owners = (cfg.owners ?? []).filter((o) => /^@[\w.-]+(\/[\w.-]+)?$/.test(o));
  if (!owners.length) return null;
  const patterns = [...new Set([...YOLO_PROTECTED, ...ALWAYS_HIGH, ...yoloKeep(cfg.yolo)])];
  const lines = patterns.map((p) => `${p.startsWith('**/') || p.startsWith('/') ? p : `/${p}`} ${owners.join(' ')}`);
  return `# Managed by agentkit from .agentkit/pr.json (owners, yolo.keep). Do not edit.\n# GitHub reads this file from the base branch, so a pull request cannot remove the owner review it requires.\n${lines.join('\n')}\n`;
}

// Managed outputs for one project: relative path -> content and mode.
// `sha` overrides the kit commit used for the CI pin. verify passes the locked commit: the pin is a stamp,
// and a shallow CI checkout cannot resolve the commit the way a local checkout does.
export async function render(dir: string, kitDir: string = KIT_DIR, opts: { sha?: string } = {}): Promise<Map<string, Output>> {
  const kit = (rel: string) => readFile(join(kitDir, rel), 'utf8');
  const found = await kitInfo(kitDir);
  const info = opts.sha ? { ...found, sha: opts.sha } : found;
  const tools = await readTools(dir);
  const shards = await readContractShards(dir);
  const vars: Record<string, string> = {
    'kit.version': info.version,
    'kit.sha': info.sha,
    'kit.sha7': info.sha.slice(0, 7),
    // Unpinned when the kit commit is unknown; `#unknown` would not resolve.
    'kit.ref': info.sha === 'unknown' ? '' : `#${info.sha}`,
    'ci.contract.shards': String(shards),
    'ci.contract.matrix': `[${Array.from({ length: shards }, (_, i) => i + 1).join(', ')}]`,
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
    put('.claude/settings.json', await claudeSettings(dir, await kit('claude/settings.json')));
    const body = await kit('claude/implementer.md');
    for (const t of IMPLEMENTERS) {
      put(`.claude/agents/${t.name}.md`, `---\nname: ${t.name}\ndescription: ${t.description}\nmodel: ${t.model}\n---\n\n${body}`);
    }
  }

  for (const file of await listFiles(join(kitDir, 'bin'), '.ts')) put(`.agentkit/bin/${file}`, await kit(`bin/${file}`));
  // ESM regardless of the project's package.json; avoids Node's module-type reparse warning on every hook call.
  put('.agentkit/bin/package.json', '{ "type": "module" }\n');
  put('.agentkit/hooks/pre-bash.sh', await kit('hooks/pre-bash.sh'), 0o755);
  put('.agentkit/hooks/pre-edit.sh', await kit('hooks/pre-edit.sh'), 0o755);
  put('.agentkit/hooks/post-edit.sh', await kit('hooks/post-edit.sh'), 0o755);
  put('.agentkit/hooks/stop-gate.sh', await kit('hooks/stop-gate.sh'), 0o755);
  put('.githooks/pre-commit', await kit('hooks/pre-commit'), 0o755);
  put('.githooks/commit-msg', await kit('hooks/commit-msg'), 0o755);
  put('.githooks/pre-push', await kit('hooks/pre-push'), 0o755);

  // The checks job is one fragment in two workflows; its own variables are substituted before it is inserted.
  const checksJob = substitute(await kit('ci/checks-job.yml'), vars).replace(/^#.*\n/, '');
  const ciVars = { ...vars, 'ci.jobs.checks': checksJob };
  put('.github/workflows/agentkit.yml', substitute(await kit('ci/agentkit.yml'), ciVars));
  put('.github/workflows/agentkit-full.yml', substitute(await kit('ci/agentkit-full.yml'), ciVars));
  put('.github/workflows/agentkit-policy.yml', substitute(await kit('ci/agentkit-policy.yml'), vars));
  put('.github/ISSUE_TEMPLATE/brief.md', await kit('github/ISSUE_TEMPLATE/brief.md'));
  put('.github/pull_request_template.md', await kit('github/pull_request_template.md'));
  const owners = await codeOwners(dir);
  if (owners) put('.github/CODEOWNERS', owners);

  put('.vale.ini', await kit('vale/vale.ini'));
  for (const file of await listFiles(join(kitDir, 'vale/Terse'), '.yml')) {
    put(`.agentkit/vale/Terse/${file}`, await kit(`vale/Terse/${file}`));
  }

  return out;
}
