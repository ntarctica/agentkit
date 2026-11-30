// Rust build cache in the gate job: cold compiles dominate verbs/check on CI for Rust projects.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as core from '../../src/core/index.ts';
import { read, tmpProject } from '../core/helpers.ts';

test('the gate job caches Rust builds when Cargo.lock exists, pinned to a commit, before verbs/check', async () => {
  const dir = await tmpProject();
  await core.init(dir);
  const ci = await read(dir, '.github/workflows/agentkit.yml');
  const gate = ci.slice(ci.indexOf('  gate:'), ci.indexOf('  pr-policy:'));
  const step = /- uses: Swatinem\/rust-cache@([0-9a-f]{40})\b[^\n]*\n\s+if: hashFiles\('Cargo\.lock'\) != ''/.exec(gate);
  assert.ok(step, 'rust-cache step pinned to a full commit SHA and conditional on Cargo.lock');
  const block = gate.slice(step.index).split(/\n\s+- /)[0];
  assert.match(block, /continue-on-error: true/, 'a cache failure must not fail the gate');
  assert.ok(gate.indexOf('rust-cache') < gate.indexOf('name: verbs/check'), 'cache restores before verbs/check');
  assert.ok(gate.indexOf('actions/checkout') < gate.indexOf('rust-cache'), 'cache needs the checkout for Cargo.lock');
});
