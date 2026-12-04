// verbs/contract runs outside gate, in N parallel shard jobs from .agentkit/config.json, behind one fixed-name
// required check `contract`.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import * as core from '../../src/core/index.ts';
import { ciJob, read, tmpProject } from '../core/helpers.ts';

async function rendered(config?: unknown): Promise<string> {
  const dir = await tmpProject();
  if (config !== undefined) {
    await mkdir(join(dir, '.agentkit'), { recursive: true });
    await writeFile(join(dir, '.agentkit/config.json'), JSON.stringify(config));
  }
  await core.init(dir);
  return read(dir, '.github/workflows/agentkit.yml');
}

test('verbs/contract runs in a contract-shard job with the gate setup, not in gate', async () => {
  const ci = await rendered();
  assert.doesNotMatch(ciJob(ci, 'gate'), /verbs\/contract/);
  const shard = ciJob(ci, 'contract-shard');
  assert.doesNotMatch(shard, /\n {4}(if|needs):/, 'shards start with gate, not after it, and are never skipped');
  assert.match(shard, /fail-fast: false/, 'every shard reports');
  const order = ['actions/checkout@', 'jdx/mise-action@', 'Swatinem/rust-cache@', 'name: verbs/contract'].map((s) => shard.indexOf(s));
  assert.ok(
    order.every((i, k) => i >= 0 && (k === 0 || i > order[k - 1])),
    'checkout, mise, rust-cache, then verbs/contract',
  );
  assert.match(shard, /grep -q 'agentkit: unimplemented' verbs\/contract/, 'skips a stub');
});

test('one shard by default: a single matrix entry and no CONTRACT_SHARD exported', async () => {
  for (const config of [undefined, { tools: ['claude'] }, { tools: ['claude'], ci: {} }]) {
    const shard = ciJob(await rendered(config), 'contract-shard');
    assert.match(shard, /\n\s+shard: \[1\]\n/);
    assert.match(shard, /name: contract shard \$\{\{ matrix\.shard \}\}\/1\n/);
    assert.match(shard, /if \[ 1 -gt 1 \]; then export CONTRACT_SHARD=/);
  }
});

test('ci.contractShards N renders N shards, each with CONTRACT_SHARD=k/N', async () => {
  const shard = ciJob(await rendered({ ci: { contractShards: 3 } }), 'contract-shard');
  assert.match(shard, /\n\s+shard: \[1, 2, 3\]\n/);
  assert.match(shard, /name: contract shard \$\{\{ matrix\.shard \}\}\/3\n/);
  assert.match(shard, /if \[ 3 -gt 1 \]; then export CONTRACT_SHARD="\$\{\{ matrix\.shard \}\}\/3"; fi\n\s+verbs\/contract/);
});

test('the contract job is the fixed-name summary: always runs, needs every shard, fails unless all succeeded', async () => {
  const job = ciJob(await rendered({ ci: { contractShards: 2 } }), 'contract');
  assert.match(job, /\n {4}if: always\(\)\n/, 'a skipped required check would count as passing');
  assert.match(job, /\n {4}needs: contract-shard\n/);
  assert.doesNotMatch(job, /\n {4}(name|strategy):/, 'check name stays `contract`');
  assert.match(job, /if \[ "\$\{\{ needs\.contract-shard\.result \}\}" != success \]; then[\s\S]*exit 1/);
});

test('ci.contractShards must be an integer from 1 to 16', async () => {
  for (const n of [0, 17, 1.5, '2', null]) {
    await assert.rejects(rendered({ ci: { contractShards: n } }), /ci\.contractShards/, `rejects ${JSON.stringify(n)}`);
  }
  assert.match(ciJob(await rendered({ ci: { contractShards: 16 } }), 'contract-shard'), /shard: \[1, 2, .*, 16\]/);
});
