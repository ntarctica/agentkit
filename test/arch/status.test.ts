import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { PKG_ROOT } from '../../src/paths.ts';
import { tmpProject } from '../core/helpers.ts';

test('plain status lists missing evidence paths, first five then a count', async () => {
  const dir = await tmpProject();
  const ev = Array.from({ length: 7 }, (_, i) => ({ path: `gone/f${i}.ts` }));
  const map = {
    version: 1,
    name: 'x',
    summary: 's',
    parts: [{ id: 'a', name: 'A', summary: 'a', kind: 'app', evidence: ev }],
    links: [],
    flows: [],
  };
  await mkdir(dirname(join(dir, '.agentkit/architecture.json')), { recursive: true });
  await writeFile(join(dir, '.agentkit/architecture.json'), JSON.stringify(map));
  const r = spawnSync(process.execPath, [join(PKG_ROOT, 'src/cli.ts'), 'status', dir], { encoding: 'utf8', timeout: 30000 });
  assert.match(
    r.stdout,
    /architecture {3}7 missing evidence paths: gone\/f0\.ts, gone\/f1\.ts, gone\/f2\.ts, gone\/f3\.ts, gone\/f4\.ts and 2 more/,
  );
});
