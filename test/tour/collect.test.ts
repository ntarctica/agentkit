import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { collect } from '../../src/tour/collect.ts';
import { tmpProject } from '../core/helpers.ts';

async function put(dir: string, rel: string, content: string): Promise<void> {
  await mkdir(dirname(join(dir, rel)), { recursive: true });
  await writeFile(join(dir, rel), content);
}

test('collect does not read a hard-problems file that resolves outside the project', async () => {
  const dir = await tmpProject();
  const map = { version: 1, name: 'x', summary: 's', parts: [], links: [], flows: [], sources: { hardProblems: 'docs/hp.md' } };
  await put(dir, '.agentkit/architecture.json', JSON.stringify(map));
  const outside = join(dir, '..', 'outside.md');
  await writeFile(outside, '## 1. Secret outside problem\n\nSECRET-BODY\n');
  await mkdir(join(dir, 'docs'));
  await symlink(outside, join(dir, 'docs/hp.md'));
  execFileSync('git', ['-C', dir, 'add', '-A']);
  const r = await collect(dir);
  assert.ok(r.data, r.errors.join('\n'));
  assert.equal(JSON.stringify(r.data).includes('SECRET'), false);
  assert.equal((r.data.hardProblems as unknown[]).length, 0);
});
