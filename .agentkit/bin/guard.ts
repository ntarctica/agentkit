// Managed by agentkit. Do not edit.
// Claude Code PreToolUse guard. Bash: deny installs and package runs outside the allowlist.
// Edit/Write/MultiEdit: deny manifest edits that add an unlisted dependency or a non-registry source.
// Accelerator only; `deps.ts check` in git hooks and CI is the gate.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import * as cargo from './cargo.ts';
import type { DepsConfig } from './common.ts';
import { inside, loadConfig, POLICY } from './common.ts';
import type { Verdict } from './npm.ts';
import * as npm from './npm.ts';
import { parseToml } from './toml.ts';

// Split a shell command into simple commands of words. Quotes group words; operators separate commands.
// Not a full shell parser: substitutions, functions and eval are not followed.
export function commands(src: string): string[][] {
  const out: string[][] = [];
  let words: string[] = [];
  let word = '';
  let inWord = false;
  const endWord = () => {
    if (inWord) words.push(word);
    word = '';
    inWord = false;
  };
  const endCmd = () => {
    endWord();
    if (words.length) out.push(words);
    words = [];
  };
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === "'") {
      const j = src.indexOf("'", i + 1);
      word += src.slice(i + 1, j < 0 ? src.length : j);
      inWord = true;
      i = j < 0 ? src.length : j;
    } else if (c === '"') {
      inWord = true;
      for (i++; i < src.length && src[i] !== '"'; i++) {
        if (src[i] === '\\' && i + 1 < src.length) i++;
        word += src[i];
      }
    } else if (c === '\\' && i + 1 < src.length) {
      word += src[++i];
      inWord = true;
    } else if (c === ';' || c === '&' || c === '|' || c === '\n' || c === '(' || c === ')' || c === '`') {
      endCmd();
    } else if (c === ' ' || c === '\t') {
      endWord();
    } else {
      word += c;
      inWord = true;
    }
  }
  endCmd();
  return out;
}

const WRAPPERS = new Set(['sudo', 'env', 'time', 'command', 'exec', 'nice', 'nohup']);

interface Allow {
  npm: Set<string>;
  cargo: Set<string>;
}

function shellVerdict(root: string, words: string[], allow: Allow): Verdict {
  let w = words;
  while (w.length && (WRAPPERS.has(w[0]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0]))) w = w.slice(1);
  const [cmd, ...rest] = w;
  if (cmd === 'cargo') return cargo.shellVerdict(rest, allow.cargo);
  return npm.shellVerdict(root, cmd, rest, allow.npm);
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

function editVerdict(root: string, tool: string, input: EditInput, cfg: DepsConfig | null): Verdict {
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

  const list = name === 'package.json' ? 'npm.allow' : 'cargo.allow';
  const allow = new Set(name === 'package.json' ? (cfg?.npm.allow ?? []) : (cfg?.cargo?.allow ?? []));
  const trusted = name === 'package.json' ? ['ok'] : ['registry', 'local'];
  for (const [dep, cls] of now) {
    if (!trusted.includes(cls) && was.get(dep) !== cls) return { deny: `${dep} would use ${cls}; only registry sources are allowed.` };
    const registry = cls === 'ok' || cls === 'registry';
    if (registry && !was.has(dep) && !allow.has(dep)) {
      return { deny: `${dep} is not in ${list}. Ask the user to approve it; do not edit that file.` };
    }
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
  let cfg: DepsConfig | null = null;
  try {
    cfg = loadConfig(root);
  } catch {
    cfg = null;
  }
  const allow: Allow = { npm: new Set(cfg?.npm.allow ?? []), cargo: new Set(cfg?.cargo?.allow ?? []) };

  let v: Verdict = null;
  const tool = req.tool_name ?? '';
  if (tool === 'Bash' && typeof req.tool_input?.command === 'string') {
    for (const words of commands(req.tool_input.command)) {
      v = shellVerdict(root, words, allow);
      if (v) break;
    }
  } else if ((tool === 'Edit' || tool === 'Write' || tool === 'MultiEdit') && req.tool_input) {
    v = editVerdict(root, tool, req.tool_input, cfg);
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
