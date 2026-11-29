import { spawn } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentSpec } from '../types.ts';

export const FAKE_MARKER = 'FAKE_PASS';
const FAKE_MODES = ['pass', 'fail', 'flaky'];

export function parseAgent(spec: string): AgentSpec {
  const i = spec.indexOf(':');
  const kind = i < 0 ? spec : spec.slice(0, i);
  const rest = i < 0 ? '' : spec.slice(i + 1);
  if (!rest) throw new Error(`agent spec '${spec}': expected <adapter>:<value>`);
  switch (kind) {
    case 'claude':
    case 'codex':
      return { id: spec, adapter: kind, model: rest };
    case 'cmd':
      return { id: spec, adapter: 'cmd', cmd: rest };
    case 'fake':
      if (!FAKE_MODES.includes(rest)) throw new Error(`agent spec '${spec}': fake mode must be pass|fail|flaky`);
      return { id: spec, adapter: 'fake', model: rest };
    default:
      throw new Error(`agent spec '${spec}': unknown adapter '${kind}' (claude|codex|cmd|fake)`);
  }
}

export const shq = (s: string): string => `'${s.replaceAll("'", "'\\''")}'`;

// `git rev-parse --local-env-vars`. Git sets these for hooks (e.g. GIT_INDEX_FILE under `commit -a`).
// Inherited by eval subprocesses, they redirect git in a trial workdir to the caller's repository.
const GIT_LOCAL_ENV = [
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CONFIG',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_OBJECT_DIRECTORY',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_GRAFT_FILE',
  'GIT_INDEX_FILE',
  'GIT_NO_REPLACE_OBJECTS',
  'GIT_REPLACE_REF_BASE',
  'GIT_PREFIX',
  'GIT_SHALLOW_FILE',
  'GIT_COMMON_DIR',
];

export function subprocessEnv(extra: NodeJS.ProcessEnv = {}, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...base, ...extra };
  for (const k of GIT_LOCAL_ENV) delete env[k];
  for (const k of Object.keys(env)) if (/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(k)) delete env[k];
  return env;
}

export interface ShellResult {
  exit: number | null; // null: killed by signal (incl. timeout)
  timedOut: boolean;
  durationMs: number;
}

// Run `sh -c cmd` in its own process group; SIGKILL the whole group on timeout.
// stdout+stderr go to outFile (appended) when given, else are discarded.
export function runShell(
  cmd: string,
  opts: { cwd: string; timeoutMs: number; outFile?: string; env?: NodeJS.ProcessEnv },
): Promise<ShellResult> {
  return new Promise((resolve, reject) => {
    const fd = opts.outFile ? openSync(opts.outFile, 'a') : undefined;
    const out = fd ?? 'ignore';
    const t0 = performance.now();
    const child = spawn('sh', ['-c', cmd], {
      cwd: opts.cwd,
      env: subprocessEnv({}, opts.env ?? process.env),
      detached: true,
      stdio: ['ignore', out, out],
    });
    let timedOut = false;
    const killGroup = () => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // group already gone
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, opts.timeoutMs);
    const done = () => {
      clearTimeout(timer);
      if (fd !== undefined) closeSync(fd);
    };
    child.on('error', (e) => {
      done();
      reject(e);
    });
    child.on('exit', (code) => {
      killGroup(); // reap background stragglers so they can't mutate the workdir during grading
      done();
      resolve({ exit: code, timedOut, durationMs: Math.round(performance.now() - t0) });
    });
  });
}

export interface Usage {
  turns?: number;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
}

export interface AgentRun extends Usage {
  exit: number | null;
  timedOut: boolean;
  durationMs: number;
}

export interface AgentContext {
  workdir: string; // host path
  promptFile: string; // host path, outside the repo
  transcriptFile: string;
  timeoutMs: number;
  trial: number;
  // Runs the agent command (host shell or container). Defaults to runShell in workdir.
  exec?: (cmd: string, opts: { timeoutMs: number; outFile?: string }) => Promise<ShellResult>;
  // Paths as the agent command sees them; default: the host paths.
  shellPaths?: { workdir: string; promptFile: string };
}

type Json = Record<string, unknown>;
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

function* jsonLines(text: string): Generator<Json> {
  for (const line of text.split('\n')) {
    if (!line.startsWith('{')) continue;
    try {
      const v: unknown = JSON.parse(line);
      if (isObj(v)) yield v;
    } catch {
      // interleaved stderr or truncated line
    }
  }
}

// Last `type: "result"` event of a claude stream-json transcript.
export function parseClaudeUsage(text: string): Usage {
  let result: Json | undefined;
  for (const ev of jsonLines(text)) if (ev.type === 'result') result = ev;
  if (!result) return {};
  const u = isObj(result.usage) ? result.usage : {};
  const out: Usage = {};
  if (typeof result.total_cost_usd === 'number') out.costUsd = result.total_cost_usd;
  if (typeof result.num_turns === 'number') out.turns = result.num_turns;
  if (isObj(result.usage)) {
    out.inputTokens = num(u.input_tokens) + num(u.cache_creation_input_tokens) + num(u.cache_read_input_tokens);
    out.outputTokens = num(u.output_tokens);
  }
  return out;
}

// Best-effort: sum usage over every event carrying one; turns = turn.completed events.
export function parseCodexUsage(text: string): Usage {
  let input = 0;
  let output = 0;
  let turns = 0;
  let sawUsage = false;
  for (const ev of jsonLines(text)) {
    if (ev.type === 'turn.completed') turns++;
    if (isObj(ev.usage)) {
      sawUsage = true;
      input += num(ev.usage.input_tokens);
      output += num(ev.usage.output_tokens);
    }
  }
  const out: Usage = {};
  if (sawUsage) {
    out.inputTokens = input;
    out.outputTokens = output;
  }
  if (turns > 0) out.turns = turns;
  return out;
}

export async function runAgent(spec: AgentSpec, ctx: AgentContext): Promise<AgentRun> {
  if (spec.adapter === 'fake') {
    const mode = spec.model;
    const writes = mode === 'pass' || (mode === 'flaky' && ctx.trial % 2 === 0);
    if (writes) await writeFile(join(ctx.workdir, FAKE_MARKER), '');
    await writeFile(ctx.transcriptFile, `fake:${mode} trial=${ctx.trial} wrote=${writes}\n`);
    return { exit: 0, timedOut: false, durationMs: 0, turns: 1, costUsd: 0.01, inputTokens: 100, outputTokens: 50 };
  }

  const paths = ctx.shellPaths ?? { workdir: ctx.workdir, promptFile: ctx.promptFile };
  const pf = shq(paths.promptFile);
  let cmd: string;
  if (spec.adapter === 'claude') {
    cmd = `claude -p --output-format stream-json --verbose --model ${shq(spec.model ?? '')} --dangerously-skip-permissions < ${pf}`;
  } else if (spec.adapter === 'codex') {
    cmd = `codex exec --json --model ${shq(spec.model ?? '')} --dangerously-bypass-approvals-and-sandbox - < ${pf}`;
  } else {
    // Placeholders expand to single-quoted paths; don't wrap them in quotes in the template.
    cmd = (spec.cmd ?? '').replaceAll('{prompt_file}', pf).replaceAll('{workdir}', shq(paths.workdir));
  }

  const opts = { timeoutMs: ctx.timeoutMs, outFile: ctx.transcriptFile };
  const r = ctx.exec ? await ctx.exec(cmd, opts) : await runShell(cmd, { cwd: ctx.workdir, ...opts });
  let usage: Usage = {};
  if (spec.adapter !== 'cmd') {
    const text = await readFile(ctx.transcriptFile, 'utf8').catch(() => '');
    usage = spec.adapter === 'claude' ? parseClaudeUsage(text) : parseCodexUsage(text);
  }
  return { ...r, ...usage };
}
