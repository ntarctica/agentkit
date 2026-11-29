// GitHub App key sources: a 0600 file, or a 1Password reference read with `op` at the moment of use.
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { chmod, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { appJwt, loadCredentials, privateKey } from '../../src/github/app.ts';

const { privateKey: pem } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

async function withConfig(creds: unknown, fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'agentkit-app-'));
  await writeFile(join(dir, 'github-app.json'), JSON.stringify(creds));
  const saved = { cfg: process.env.AGENTKIT_CONFIG_DIR, op: process.env.AGENTKIT_OP };
  process.env.AGENTKIT_CONFIG_DIR = dir;
  try {
    await fn(dir);
  } finally {
    for (const [k, v] of [
      ['AGENTKIT_CONFIG_DIR', saved.cfg],
      ['AGENTKIT_OP', saved.op],
    ] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('a 1Password reference is read with op read and never needs a file on disk', async () => {
  await withConfig({ appId: 123, privateKeyRef: 'op://Private/agentkit GitHub App/private key' }, async (dir) => {
    const op = join(dir, 'op');
    await writeFile(join(dir, 'key.pem'), pem);
    // Stand-in for the 1Password CLI: records its arguments, prints the key.
    await writeFile(op, `#!/bin/sh\nprintf '%s\\n' "$@" > "${join(dir, 'args')}"\ncat "${join(dir, 'key.pem')}"\n`);
    await chmod(op, 0o755);
    process.env.AGENTKIT_OP = op;
    const creds = await loadCredentials();
    const key = await privateKey(creds);
    assert.equal(key, pem);
    const { readFile } = await import('node:fs/promises');
    const args = (await readFile(join(dir, 'args'), 'utf8')).trim().split('\n');
    assert.deepEqual(args, ['read', 'op://Private/agentkit GitHub App/private key']);
    assert.match(appJwt(123, key), /^[\w-]+\.[\w-]+\.[\w-]+$/);
  });
});

test('a reference that is not op:// is refused, and op failures name the fix', async () => {
  await withConfig({ appId: 123, privateKeyRef: 'file:///tmp/key.pem' }, async () => {
    await assert.rejects(loadCredentials(), /op:\/\//);
  });
  await withConfig({ appId: 123, privateKeyRef: 'op://Private/missing/key' }, async (dir) => {
    const op = join(dir, 'op');
    await writeFile(op, '#!/bin/sh\necho "[ERROR] item not found" >&2\nexit 1\n');
    await chmod(op, 0o755);
    process.env.AGENTKIT_OP = op;
    await assert.rejects(privateKey(await loadCredentials()), /1Password.*(unlock|signed in)|item not found/i);
  });
});

test('credentials need a key file or a key reference', async () => {
  await withConfig({ appId: 123 }, async () => {
    await assert.rejects(loadCredentials(), /privateKeyRef|privateKeyPath/);
  });
});
