// The published package is compiled from src/ only (tsconfig.build.json, rootDir src), and kit/bin is copied into
// projects as standalone files. So src/ must not import from kit/; code both need is duplicated and kept identical.
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { PKG_ROOT } from '../../src/paths.ts';

async function sources(dir: string): Promise<string[]> {
  const entries = await readdir(join(PKG_ROOT, dir), { withFileTypes: true, recursive: true });
  return entries.filter((e) => e.isFile() && e.name.endsWith('.ts')).map((e) => join(e.parentPath, e.name));
}

test('nothing under src/ imports from kit/ (the build compiles src/ alone)', async () => {
  for (const file of await sources('src')) {
    const text = await readFile(file, 'utf8');
    assert.doesNotMatch(text, /from ['"](\.\.\/)+kit\//, file);
  }
});

test('the TOML parser copy in src/ matches kit/bin/toml.ts apart from the header', async () => {
  const body = (text: string) => text.slice(text.indexOf('\n// TOML parser'));
  const kit = await readFile(join(PKG_ROOT, 'kit/bin/toml.ts'), 'utf8');
  const src = await readFile(join(PKG_ROOT, 'src/core/toml.ts'), 'utf8');
  assert.equal(body(src), body(kit));
});
