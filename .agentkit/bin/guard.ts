// Managed by agentkit. Do not edit.
// Claude Code PreToolUse guard. Bash: deny lockfile-changing installs unless lock-only with scripts ignored,
// non-registry sources, global installs, and runs of packages that are neither installed nor locked.
// Edit/Write/MultiEdit: deny manifest edits that add a non-registry source.
// Accelerator only; `deps.ts check` and `deps.ts audit` in git hooks and CI are the gate.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import * as cargo from './cargo.ts';
import { inside, POLICY } from './common.ts';
import type { LockView, Verdict } from './npm.ts';
import * as npm from './npm.ts';
import * as npmlock from './npmlock.ts';
import { commands, program } from './shell.ts';
import { parseToml } from './toml.ts';

export { commands } from './shell.ts';

function lockView(root: string): LockView {
  let names: Set<string> | null = null;
  return {
    inSync: () => npmlock.lockInSync(root),
    has: (name) => {
      if (names === null) {
        try {
          names = new Set(npmlock.locked(root).map((p) => p.name));
        } catch {
          names = new Set();
        }
      }
      return names.has(name);
    },
    bin: (name) => existsSync(join(root, 'node_modules/.bin', name)),
  };
}

function shellVerdict(words: string[], lock: LockView): Verdict {
  const [cmd, ...rest] = program(words);
  if (cmd === 'cargo') return cargo.shellVerdict(rest);
  return npm.shellVerdict(cmd, rest, lock);
}

// ---- manifest edits ----

interface EditInput {
  file_path?: unknown;
  content?: unknown;
  old_string?: unknown;
  new_string?: unknown;
  replace_all?: unknown;
  edits?: unknown;
}

function applyEdit(text: string, oldS: unknown, newS: unknown, all: unknown): string | null {
  if (typeof oldS !== 'string' || typeof newS !== 'string') return null;
  if (oldS === '') return text === '' ? newS : null;
  if (!text.includes(oldS)) return null;
  return all === true ? text.split(oldS).join(newS) : text.replace(oldS, () => newS);
}

// The file content the tool call would produce, or null when it cannot be determined.
function resultingContent(tool: string, input: EditInput, before: string): string | null {
  if (tool === 'Write') return typeof input.content === 'string' ? input.content : null;
  if (tool === 'Edit') return applyEdit(before, input.old_string, input.new_string, input.replace_all);
  if (tool === 'MultiEdit' && Array.isArray(input.edits)) {
    let text: string | null = before;
    for (const e of input.edits as EditInput[]) {
      if (text === null) return null;
      text = applyEdit(text, e.old_string, e.new_string, e.replace_all);
    }
    return text;
  }
  return null;
}

// name -> source class. Throws when the text does not parse.
function npmSources(root: string, text: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!text.trim()) return out;
  for (const [n, spec] of npm.manifestDeps(text)) out.set(n, npm.specAllowed(root, spec) ? 'ok' : `"${spec}"`);
  return out;
}

function cargoSources(root: string, dir: string, text: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!text.trim()) return out;
  for (const d of cargo.depsOf(root, dir, parseToml(text))) {
    const cls = d.source === 'registry' ? 'registry' : d.source === 'path' && !d.outside ? 'local' : `${d.source} "${d.detail}"`;
    // Keep the least trusted class when a crate appears in several tables.
    if (!out.has(d.name) || out.get(d.name) === 'registry' || out.get(d.name) === 'local') out.set(d.name, cls);
  }
  return out;
}

// Resolve symlinks through the nearest existing ancestor, so a file that does not exist yet still
// compares equal to the project root (macOS: /var is a link to /private/var).
function real(p: string): string {
  let dir = p;
  const rest: string[] = [];
  while (!existsSync(dir) && dirname(dir) !== dir) {
    rest.unshift(basename(dir));
    dir = dirname(dir);
  }
  try {
    return join(realpathSync(dir), ...rest);
  } catch {
    return p;
  }
}

function editVerdict(root: string, tool: string, input: EditInput): Verdict {
  if (typeof input.file_path !== 'string') return null;
  const path = real(isAbsolute(input.file_path) ? input.file_path : resolve(root, input.file_path));
  const name = basename(path);
  if (name !== 'package.json' && name !== 'Cargo.toml') return null;
  if (!inside(root, path) || relative(root, path).split(/[\\/]/).includes('node_modules')) return null;

  let before = '';
  try {
    before = existsSync(path) ? readFileSync(path, 'utf8') : '';
  } catch {
    return null;
  }
  const after = resultingContent(tool, input, before);
  if (after === null) return null;

  let was: Map<string, string>;
  let now: Map<string, string>;
  try {
    now = name === 'package.json' ? npmSources(root, after) : cargoSources(root, dirname(path), after);
  } catch {
    return null; // unparseable mid-edit content: left to `deps.ts check`
  }
  try {
    was = name === 'package.json' ? npmSources(root, before) : cargoSources(root, dirname(path), before);
  } catch {
    was = new Map();
  }

  const trusted = name === 'package.json' ? ['ok'] : ['registry', 'local'];
  for (const [dep, cls] of now) {
    if (!trusted.includes(cls) && was.get(dep) !== cls) return { deny: `${dep} would use ${cls}; only registry sources are allowed.` };
  }
  return null;
}

// ---- entry ----

export function guard(root: string, input: string): string {
  let req: { tool_name?: string; tool_input?: EditInput & { command?: unknown } };
  try {
    req = JSON.parse(input);
  } catch {
    return '';
  }
  let v: Verdict = null;
  const tool = req.tool_name ?? '';
  if (tool === 'Bash' && typeof req.tool_input?.command === 'string') {
    const lock = lockView(root);
    for (const words of commands(req.tool_input.command)) {
      v = shellVerdict(words, lock);
      if (v) break;
    }
  } else if ((tool === 'Edit' || tool === 'Write' || tool === 'MultiEdit') && req.tool_input) {
    v = editVerdict(root, tool, req.tool_input);
  }
  if (!v) return '';
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: `agentkit: ${v.deny} ${POLICY}`,
    },
  });
}
