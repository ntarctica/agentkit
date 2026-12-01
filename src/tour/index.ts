// `agentkit tour`: collect the project's map, records and harness facts and write one self-contained page.
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';
import { collect } from './collect.ts';
import { render } from './render.ts';

export const DEFAULT_OUT = '.agentkit/tour.html';

export async function tour(dir: string, opts: { out?: string; proposed?: boolean } = {}): Promise<number> {
  const root = resolve(dir);
  const r = await collect(root, { proposed: opts.proposed });
  if (!r.data) {
    for (const e of r.errors) console.error(e);
    return 1;
  }
  const out = resolve(root, opts.out ?? DEFAULT_OUT);
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, render(r.data));
  console.log(relative(root, out) || out);
  return 0;
}
