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
