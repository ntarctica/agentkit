import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Lock } from '../types.ts';

export const LOCK_PATH = '.agentkit/lock.json';

export const sha256 = (content: string): string => createHash('sha256').update(content).digest('hex');

// ENOTDIR: a parent path component is a file. Same outcome as absent.
export async function readOptional(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw e;
  }
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v === null || typeof v !== 'object') return v;
  const src = v as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(src).sort()) out[k] = sortKeys(src[k]);
  return out;
}

// Sorted keys keep lock diffs minimal and make repeated syncs byte-identical.
export const stableJson = (v: unknown): string => `${JSON.stringify(sortKeys(v), null, 2)}\n`;

// Project-owned files that managed output is rendered from. kit/bin/synced.ts repeats this list and formula.
export const INPUTS = ['.agentkit/project.md', '.agentkit/config.json', '.agentkit/pr.json', '.agentkit/overlays/claude.md'];

export async function inputsHash(dir: string): Promise<string> {
  const read = (rel: string) => readOptional(join(dir, rel)).catch(() => null);
  const pairs: Array<[string, string | null]> = [];
  for (const p of INPUTS) pairs.push([p, await read(p)]);
  return sha256(JSON.stringify(pairs));
}

export async function readLock(dir: string): Promise<Lock | null> {
  const raw = await readOptional(join(dir, LOCK_PATH));
  if (raw === null) return null;
  let lock: Partial<Lock>;
  try {
    lock = JSON.parse(raw);
  } catch {
    throw new Error(`${LOCK_PATH}: invalid JSON`);
  }
  return {
    kit: { version: lock.kit?.version ?? 'unknown', sha: lock.kit?.sha ?? 'unknown' },
    config: lock.config ?? 'default',
    files: lock.files ?? {},
    ...(typeof lock.inputs === 'string' ? { inputs: lock.inputs } : {}),
  };
}
