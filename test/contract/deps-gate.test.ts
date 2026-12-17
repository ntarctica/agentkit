// Boundary suite for holes in the offline dependency gate (`deps.ts check`) and the guard.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { bash, decide, deps, json, project, put, writeNpm } from './deps-fake.ts';

test('a tarball file name is a local file spec: check and the guard reject it', async () => {
  const dir = await project();
  for (const spec of ['evil.tgz', 'evil-1.0.0.tar.gz', 'evil.tar', 'EVIL.TGZ', 'evil.Tar.Gz']) {
    await writeNpm(dir, { evil: spec }, { evil: '1.0.0' });
    const r = await deps(dir, 'check');
    assert.equal(r.status, 1, spec);
    assert.match(r.stderr, new RegExp(`evil \\(dependencies\\): "${spec.replace(/\./g, '\\.')}" is not a registry package`), spec);
    assert.equal(await bash(dir, `npm i ${spec} --package-lock-only --ignore-scripts`), 'deny', spec);
  }
  await put(dir, 'package.json', json({ name: 'p', dependencies: {} }));
  const edit = await decide(dir, {
    tool_name: 'Edit',
    tool_input: {
      file_path: join(dir, 'package.json'),
      old_string: '"dependencies": {}',
      new_string: '"dependencies": { "evil": "evil.tgz" }',
    },
  });
  assert.equal(edit.decision, 'deny');
  assert.equal(await bash(dir, 'npm i tgz --package-lock-only --ignore-scripts'), 'allow', 'a package named tgz is a registry name');
});
