import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KIT_DIR } from '../../src/paths.ts';

export async function tmpProject(name = 'proj'): Promise<string> {
  const dir = join(await mkdtemp(join(tmpdir(), 'agentkit-')), name);
  execFileSync('git', ['init', '-q', dir]);
  return dir;
}

// Mutable copy of the kit for kit-change tests.
export async function tmpKit(): Promise<string> {
  const dir = join(await mkdtemp(join(tmpdir(), 'agentkit-kit-')), 'kit');
  await cp(KIT_DIR, dir, { recursive: true });
  return dir;
}

export const read = (dir: string, rel: string): Promise<string> => readFile(join(dir, rel), 'utf8');

export const exists = (dir: string, rel: string): Promise<boolean> =>
  stat(join(dir, rel)).then(
    () => true,
    () => false,
  );

export const isExecutable = async (dir: string, rel: string): Promise<boolean> => ((await stat(join(dir, rel))).mode & 0o100) !== 0;

// One job of a rendered workflow: from `  name:` up to the next top-level job key.
export function ciJob(ci: string, name: string): string {
  const start = ci.indexOf(`\n  ${name}:\n`);
  assert.ok(start >= 0, `job ${name} exists`);
  const rest = ci.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z-]+:\n/);
  return next < 0 ? rest : rest.slice(0, next + 1);
}
