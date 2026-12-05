// verify renders the CI pin from the locked kit commit: a shallow CI checkout resolves a different commit.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { init, verify } from '../../src/core/index.ts';
import { tmpProject } from './helpers.ts';

test('a CI pin matching the locked kit commit is not drift', async () => {
  const dir = await tmpProject();
  await init(dir);
  const lockPath = join(dir, '.agentkit/lock.json');
  const lock = JSON.parse(await readFile(lockPath, 'utf8'));
  const locked = '1'.repeat(40);
  for (const wf of ['agentkit.yml', 'agentkit-policy.yml', 'agentkit-full.yml']) {
    const ciPath = join(dir, '.github/workflows', wf);
    const ci = (await readFile(ciPath, 'utf8')).replaceAll(`agentkit#${lock.kit.sha}`, `agentkit#${locked}`);
    assert.match(ci, new RegExp(`agentkit#${locked}`), wf);
    await writeFile(ciPath, ci);
  }
  lock.kit.sha = locked;
  await writeFile(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
  assert.deepEqual(await verify(dir), []);
});
