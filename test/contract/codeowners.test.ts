// Code owners close the gap a PR-supplied workflow leaves open: GitHub reads CODEOWNERS from the base
// branch and requires an owner's approval for matching paths, whatever the PR's CI reports.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import * as core from '../../src/core/index.ts';
import { exists, read, tmpProject } from '../core/helpers.ts';

// biome-ignore lint/suspicious/noExplicitAny: module surface added by this change
const github = (): Promise<any> => import('../../src/github/index.ts');

async function withPrConfig(cfg: unknown): Promise<string> {
  const dir = await tmpProject();
  const path = join(dir, '.agentkit/pr.json');
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(cfg, null, 2)}\n`);
  await core.init(dir);
  return dir;
}

const RISK = { high: ['.github/**', 'AGENTS.md', '**/migrations/**', 'Dockerfile'], maxLowLines: 400, maxLowFiles: 25 };

// Approved change (yolo mode): CODEOWNERS covers the protected harness and policy paths, not every high-risk path;
// pr-policy enforces approval for the rest from the base branch.
test('sync renders CODEOWNERS for the protected paths and pr.json when owners are set', async () => {
  const dir = await withPrConfig({ owners: ['@octo', '@acme/leads'], risk: RISK, ui: [] });
  const lines = (await read(dir, '.github/CODEOWNERS')).split('\n').filter((l) => l && !l.startsWith('#'));
  for (const pattern of ['/.github/workflows/**', '/.github/CODEOWNERS', '/AGENTS.md', '/verbs/**', '/.agentkit/pr.json']) {
    assert.ok(lines.includes(`${pattern} @octo @acme/leads`), `${pattern}: ${lines.join(' | ')}`);
  }
  assert.ok(!lines.some((l) => l.startsWith('**/migrations/**')), 'non-protected high-risk path in CODEOWNERS');
});

test('no CODEOWNERS is rendered without owners', async () => {
  const dir = await withPrConfig({ risk: RISK, ui: [] });
  assert.equal(await exists(dir, '.github/CODEOWNERS'), false);
});

test('the setup ruleset requires code-owner review exactly when owners are configured', async () => {
  const { desiredRuleset } = await github();
  const rule = (cfg: unknown) =>
    (desiredRuleset(cfg).rules as Array<{ type: string; parameters?: Record<string, unknown> }>).find((r) => r.type === 'pull_request')
      ?.parameters;
  assert.equal(rule({ owners: ['@octo'], risk: RISK, ui: [] })?.require_code_owner_review, true);
  assert.equal(rule({ risk: RISK, ui: [] })?.require_code_owner_review, false);
});
