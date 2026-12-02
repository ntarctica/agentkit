// Lint checks in status(): Cargo.toml and biome config are parsed, not text-matched.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { init, status } from '../../src/core/index.ts';
import { exists, read, tmpProject } from './helpers.ts';

const PKG = '[package]\nname = "x"\nversion = "0.1.0"\nedition = "2021"\n';

async function lintOf(files: Record<string, string>): Promise<string[]> {
  const dir = await tmpProject();
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, rel)), { recursive: true });
    await writeFile(join(dir, rel), content);
  }
  return (await status(dir)).lint;
}

const clippy = (lints: string) => lintOf({ 'Cargo.toml': `${PKG}\n${lints}` });
const biome = (rule: string, name = 'biome.json') =>
  lintOf({ [name]: `{"linter":{"rules":{"complexity":{"noExcessiveCognitiveComplexity":${rule}}}}}` });

test('clippy lints: warn, deny, forbid and level tables enable; allow and absent do not', async () => {
  for (const v of ['"warn"', '"deny"', '"forbid"', '{ level = "warn", priority = -1 }']) {
    const w = await clippy(`[lints.clippy]\ntoo_many_lines = ${v}\ncognitive_complexity = ${v}\n`);
    assert.deepEqual(w, [], v);
  }
  const allow = await clippy('[lints.clippy]\ntoo_many_lines = "allow"\ncognitive_complexity = { level = "allow" }\n');
  assert.equal(allow.length, 2);
  assert.equal((await clippy('')).length, 2);
});

test('clippy lints: workspace tables, dotted and quoted keys, and inline tables are read', async () => {
  assert.deepEqual(await clippy('[workspace.lints.clippy]\ntoo_many_lines = "warn"\ncognitive_complexity = "warn"\n'), []);
  assert.deepEqual(await clippy('[lints]\nclippy.too_many_lines = "warn"\nclippy.cognitive_complexity = "deny"\n'), []);
  assert.deepEqual(await clippy('[lints.clippy]\n"too_many_lines" = "warn"\n\'cognitive_complexity\' = "warn"\n'), []);
  assert.deepEqual(await clippy('[lints]\nclippy = { too_many_lines = "warn", cognitive_complexity = "warn" }\n'), []);
  const commented = await clippy('[lints.clippy]\n# too_many_lines = "warn"\ncognitive_complexity = "warn"\n');
  assert.equal(commented.length, 1);
  assert.match(commented[0] ?? '', /too_many_lines/);
});

test('clippy lints: an unparseable Cargo.toml warns with the file name', async () => {
  const w = await lintOf({ 'Cargo.toml': '[package\nname = ' });
  assert.equal(w.length, 1);
  assert.match(w[0] ?? '', /Cargo\.toml/);
});

test('biome: warn, error, info and level objects enable; off and absent do not', async () => {
  for (const v of ['"warn"', '"error"', '"info"', '{"level":"error","options":{}}']) assert.deepEqual(await biome(v), [], v);
  for (const v of ['"off"', '{"level":"off"}', '{}', 'true']) assert.equal((await biome(v)).length, 1, v);
});

test('biome.jsonc: comments are stripped outside strings; parse failure warns with the file name', async () => {
  const src = `{
  // line comment
  "linter": { /* block */ "rules": { "complexity": { "noExcessiveCognitiveComplexity": "warn" } } },
  "files": { "ignore": ["//not-a-comment", "/*x*/"] }
}`;
  assert.deepEqual(await lintOf({ 'biome.jsonc': src }), []);
  const bad = await lintOf({ 'biome.json': '{ nope' });
  assert.equal(bad.length, 1);
  assert.match(bad[0] ?? '', /biome\.json/);
  const comment = await lintOf({
    'biome.json': '{"linter":{"rules":{"recommended":true}}} // only the word noExcessiveCognitiveComplexity',
  });
  assert.equal(comment.length, 1);
});

test('init keeps an existing .clippy.toml and writes no clippy.toml', async () => {
  const dir = await tmpProject();
  await writeFile(join(dir, 'Cargo.toml'), `${PKG}\n[dependencies]\n`);
  await writeFile(join(dir, 'Cargo.lock'), '# lock\nversion = 4\n');
  await writeFile(join(dir, '.clippy.toml'), 'too-many-lines-threshold = 120\n');
  await init(dir);
  assert.equal(await exists(dir, 'clippy.toml'), false);
  assert.equal(await read(dir, '.clippy.toml'), 'too-many-lines-threshold = 120\n');
});
