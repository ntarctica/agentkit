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

test('--proposed marks added, removed and changed links and lists them in the note', async () => {
  const { render } = await import('../../src/tour/render.ts');
  const dir = await tmpProject();
  const part = (id: string) => ({ id, name: id.toUpperCase(), summary: id, kind: 'app' });
  const link = (id: string, to: string, summary = 'x') => ({ id, from: 'a', to, kind: 'calls', summary });
  const base = { version: 1, name: 'x', summary: 's', parts: [part('a'), part('b'), part('c')], flows: [] };
  const cur = { ...base, links: [link('a-b', 'b'), link('a-c', 'c')] };
  const prop = { ...base, links: [link('a-b', 'b', 'changed summary'), link('b-a', 'a')] };
  await put(dir, '.agentkit/architecture.json', JSON.stringify(cur));
  await put(dir, '.agentkit/architecture.proposed.json', JSON.stringify(prop));
  const r = await collect(dir, { proposed: true });
  assert.ok(r.data, r.errors.join('\n'));
  const html = render(r.data);
  for (const [id, kind] of [
    ['b-a', 'added'],
    ['a-c', 'removed'],
    ['a-b', 'changed'],
  ]) {
    assert.match(html, new RegExp(`<path data-link="${id}"[^>]*data-change="${kind}"`), id);
  }
  assert.match(html, /Links\. Added: b-a\. Removed: a-c\. Changed: a-b\./);
  assert.doesNotMatch(html, /No changes/);
});
