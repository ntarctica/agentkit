// Review findings on yolo mode: the self-hosted gate code, malformed yolo.keep, huge day counts.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig, yoloUntil } from '../../src/github/index.ts';
import { evaluate } from '../../src/github/policy.ts';

const BODY = `## Summary\n\nx\n\n## Risk\n\nx\n\n## Brief and design\n\nGoal: x.\nAlternatives: y (z).\n\n## Tests and gates\n\nx\n\n## Visuals\n\nn/a\n\n## Review\n\nx\n<!-- agentkit-review {"version":1,"base":"a","head":"b","findings":[]} -->\n`;
const until = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);

async function project(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'agentkit-yolo-h-'));
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(join(dir, rel, '..'), { recursive: true });
    await writeFile(join(dir, rel), content);
  }
  return dir;
}

const run = (config: Awaited<ReturnType<typeof loadConfig>>, path: string) =>
  evaluate({
    title: 'feat(x): y',
    body: BODY,
    labels: ['risk:high'],
    files: [{ path, additions: 1, deletions: 1 }],
    reviews: [],
    botLogin: 'bot[bot]',
    config,
    yoloUntil: until,
  });

test('in agentkit itself, yolo cannot merge changes to the code that runs pr-policy', async () => {
  const dir = await project({
    'package.json': '{ "name": "agentkit" }\n',
    'bin/agentkit.js': '',
    '.agentkit/pr.json': '{ "risk": { "high": ["src/github/**"] } }\n',
  });
  const cfg = await loadConfig(dir);
  for (const path of [
    'src/github/policy.ts',
    'src/github/glob.ts',
    'src/cli.ts',
    'bin/agentkit.js',
    'package.json',
    'kit/ci/agentkit.yml',
  ]) {
    assert.equal(run(cfg, path).merge, 'human', path);
  }
  assert.equal(run(cfg, 'test/x.test.ts').merge, 'auto');
});

test('yolo cannot merge a change to the toolchain config the pr-policy job sets up from', async () => {
  const dir = await project({ 'package.json': '{ "name": "shop" }\n', '.agentkit/pr.json': '{}\n' });
  const cfg = await loadConfig(dir);
  for (const path of ['mise.toml', '.mise.toml', '.tool-versions', '.config/mise/config.toml']) {
    assert.equal(run(cfg, path).merge, 'human', path);
  }
});

test('another project named differently gets no extra protected paths', async () => {
  const dir = await project({ 'package.json': '{ "name": "shop" }\n', '.agentkit/pr.json': '{}\n' });
  assert.equal(run(await loadConfig(dir), 'src/cart.ts').merge, 'auto');
});

test('a yolo.keep string is one pattern, not one per character; non-strings are dropped', async () => {
  const dir = await project({ '.agentkit/pr.json': '{ "yolo": { "keep": "src/secret/**" } }\n' });
  const cfg = await loadConfig(dir);
  assert.deepEqual(cfg.yolo?.keep, ['src/secret/**']);
  assert.equal(run(cfg, 'src/secret/a.ts').merge, 'human');
  const mixed = await project({ '.agentkit/pr.json': '{ "yolo": { "keep": ["a/**", 3, null] } }\n' });
  assert.deepEqual((await loadConfig(mixed)).yolo?.keep, ['a/**']);
});

test('a huge day count is a clean error, not a thrown RangeError', () => {
  const r = yoloUntil('999999999d');
  assert.ok('error' in r);
  assert.match(r.error, /30 days/);
});
