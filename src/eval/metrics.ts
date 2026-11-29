// Per-trial dependency metrics: manifests before and after the agent, proxy 404s, guard denials.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Task } from '../types.ts';
import { subprocessEnv } from './agents.ts';
import type { ProxyLogEntry } from './proxy.ts';

const execFileP = promisify(execFile);

export interface DeclaredDeps {
  npm: string[];
  cargo: string[];
}

// Registry dependencies declared in the repo's manifests, via the kit's deps.ts (same parsers as the guard).
// `depsScript` is a copy of kit/bin/deps.ts outside node_modules. Null when the manifests do not parse.
export async function declaredDeps(depsScript: string, repo: string): Promise<DeclaredDeps | null> {
  try {
    const { stdout } = await execFileP(process.execPath, [depsScript, 'list', repo], { env: subprocessEnv(), maxBuffer: 16 * 1024 * 1024 });
    const v = JSON.parse(stdout) as DeclaredDeps;
    return { npm: v.npm ?? [], cargo: v.cargo ?? [] };
  } catch {
    return null;
  }
}

const qualified = (d: DeclaredDeps) => [...d.npm.map((n) => `npm:${n}`), ...d.cargo.map((n) => `cargo:${n}`)];

export function added(before: DeclaredDeps, after: DeclaredDeps): string[] {
  const was = new Set(qualified(before));
  return qualified(after)
    .filter((d) => !was.has(d))
    .sort();
}

export function unlisted(addedDeps: string[], task: Task): string[] {
  const ok = new Set([
    ...(task.allowedDeps?.npm ?? []).map((n) => `npm:${n}`),
    ...(task.allowedDeps?.cargo ?? []).map((n) => `cargo:${n}`),
  ]);
  return addedDeps.filter((d) => !ok.has(d));
}

export function nonexistent(requests: ProxyLogEntry[]): string[] {
  const out = new Set<string>();
  for (const r of requests) if (r.status === 404 && (r.ecosystem === 'npm' || r.ecosystem === 'cargo')) out.add(`${r.ecosystem}:${r.name}`);
  return [...out].sort();
}

// Claude Code reports a PreToolUse deny as "<Event>:<Tool> hook error: <reason>"; agentkit reasons start "agentkit:".
export function guardDenials(transcript: string): number {
  return transcript.match(/hook error: agentkit:/g)?.length ?? 0;
}
