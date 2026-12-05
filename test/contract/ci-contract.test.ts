// verbs/contract runs in N parallel shard jobs (from .agentkit/config.json) in the on-demand full workflow. Pull
// requests run only `checks`; the required `gate` summarises it.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import * as core from '../../src/core/index.ts';
import { desiredRuleset } from '../../src/github/index.ts';
import { ciJob, read, tmpProject } from '../core/helpers.ts';

async function rendered(config?: unknown): Promise<string> {
  const dir = await tmpProject();
  if (config !== undefined) {
    await mkdir(join(dir, '.agentkit'), { recursive: true });
    await writeFile(join(dir, '.agentkit/config.json'), JSON.stringify(config));
  }
  await core.init(dir);
  return read(dir, '.github/workflows/agentkit-full.yml');
}

async function prWorkflow(): Promise<string> {
  const dir = await tmpProject();
  await core.init(dir);
  return read(dir, '.github/workflows/agentkit.yml');
}

test('verbs/contract runs in a contract-shard job with the checks setup, not in checks or on pull requests', async () => {
  assert.doesNotMatch(await prWorkflow(), /name: verbs\/contract|^ {2}contract-shard:/m);
  const ci = await rendered();
  assert.doesNotMatch(ciJob(ci, 'checks'), /verbs\/contract/);
  assert.match(ciJob(ci, 'checks'), /name: verbs\/check\n/);
  const shard = ciJob(ci, 'contract-shard');
  assert.doesNotMatch(shard, /\n {4}(if|needs):/, 'shards start with checks, not after it, and are never skipped');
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

test('gate is the PR summary: always runs, needs checks, fails unless it succeeded', async () => {
  const job = ciJob(await prWorkflow(), 'gate');
  assert.match(job, /\n {4}if: always\(\)\n/, 'a skipped required check would count as passing');
  assert.match(job, /\n {4}needs: checks\n/);
  assert.doesNotMatch(job, /\n {4}(name|strategy):/, 'check name stays `gate`');
  assert.match(job, /"\$\{\{ needs\.checks\.result \}\}" != success[\s\S]*exit 1/);
});

test('the full workflow summary fails unless checks, every shard and audit succeeded', async () => {
  const job = ciJob(await rendered({ ci: { contractShards: 2 } }), 'full');
  assert.match(job, /\n {4}if: always\(\)\n/);
  assert.match(job, /\n {4}needs: \[checks, contract-shard, audit\]\n/);
  for (const need of ['checks', 'contract-shard', 'audit'])
    assert.match(job, new RegExp(`"\\$\\{\\{ needs\\.${need}\\.result \\}\\}" != success`), need);
});

test('the required checks are gate and pr-policy; audit no longer reports on pull requests', () => {
  const rule = desiredRuleset({ risk: { high: [], maxLowLines: 400, maxLowFiles: 25 }, ui: [] } as Parameters<
    typeof desiredRuleset
  >[0]).rules.find((r) => r.type === 'required_status_checks') as {
    parameters: { required_status_checks: Array<{ context: string }> };
  };
  assert.deepEqual(rule.parameters.required_status_checks.map((c) => c.context).sort(), ['gate', 'pr-policy']);
});

test('ci config is validated: contractShards an integer from 1 to 16, no other keys', async () => {
  for (const n of [0, 17, 1.5, '2', null]) {
    await assert.rejects(rendered({ ci: { contractShards: n } }), /ci\.contractShards/, `rejects ${JSON.stringify(n)}`);
  }
  for (const ci of [4, 'x', null, [2]]) {
    await assert.rejects(rendered({ ci }), /"ci" must be an object/, `rejects ci ${JSON.stringify(ci)}`);
  }
  await assert.rejects(rendered({ ci: { contractShard: 2 } }), /unknown key "ci\.contractShard"/);
  assert.match(ciJob(await rendered({ ci: { contractShards: 16 } }), 'contract-shard'), /shard: \[1, 2, .*, 16\]/);
});
