// Designs live in pull requests, durable truths in living files: the PR's "Brief and design" carries the approved
// design; hard problems are a kit convention; the plan step asks once for approval and checks high-risk plans with a fresh subagent.
import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import * as core from '../../src/core/index.ts';
import { read, tmpProject } from '../core/helpers.ts';

// biome-ignore lint/suspicious/noExplicitAny: module surface
const policy = (): Promise<any> => import('../../src/github/policy.ts');
// biome-ignore lint/suspicious/noExplicitAny: module surface
const github = (): Promise<any> => import('../../src/github/index.ts');

const body = (design: string) => `## Summary

Adds a thing.

## Risk

Low.

## Brief and design

${design}

## Tests and gates

- verbs/check: check: ok

## Visuals

n/a

## Review

No findings.
<!-- agentkit-review {"version":1,"base":"a","head":"b","findings":[]} -->
`;

const DESIGN = `Goal: discount codes at checkout.
Design: a codes table and a pure apply function called by checkout.
Alternatives: a pricing-rules engine (too general for one rule type); client-side codes (trusts the client).
Risks: stacking with sales prices is untested beyond two codes.`;

function input(over: Record<string, unknown> = {}) {
  return {
    title: 'feat(cart): add discount codes',
    body: body(DESIGN),
    labels: [],
    files: [{ path: 'src/cart.ts', additions: 20, deletions: 3 }],
    reviews: [],
    botLogin: 'bot[bot]',
    config: { risk: { high: [], maxLowLines: 400, maxLowFiles: 25 }, ui: ['ui/**'] },
    ...over,
  };
}

test('pr-policy requires the approved design in "Brief and design": Goal and Alternatives, or Trivial with a reason', async () => {
  const { evaluate } = await policy();
  assert.deepEqual(evaluate(input()).failures, []);
  assert.deepEqual(evaluate(input({ body: body('Trivial: typo in the README.') })).failures, []);
  for (const weak of ['Brief approved in session.', 'Goal: discount codes.', 'Alternatives: none.', 'Trivial:']) {
    const r = evaluate(input({ body: body(weak) }));
    assert.equal(r.ok, false, weak);
    assert.ok(
      r.failures.some((f: string) => /Brief and design/.test(f) && /Goal/.test(f) && /Alternatives/.test(f) && /Trivial/.test(f)),
      `${weak}: ${r.failures.join('; ')}`,
    );
  }
});

test('the visuals rule ignores UI files the PR deletes', async () => {
  const { evaluate } = await policy();
  const { toPrFiles } = await github();
  const files = toPrFiles([
    { filename: 'ui/app.js', status: 'removed', additions: 0, deletions: 40 },
    { filename: 'src/cart.ts', status: 'modified', additions: 2, deletions: 1 },
  ]);
  assert.deepEqual(evaluate(input({ files })).failures, []);
  const changed = toPrFiles([{ filename: 'ui/app.js', status: 'modified', additions: 3, deletions: 1 }]);
  assert.ok(evaluate(input({ files: changed })).failures.some((f: string) => /visuals/.test(f)));
});

test('the PR template asks for the compact design', async () => {
  const dir = await tmpProject();
  await core.init(dir);
  const template = await read(dir, '.github/pull_request_template.md');
  const section = template.slice(template.indexOf('## Brief and design'), template.indexOf('## Tests and gates'));
  for (const field of ['Goal:', 'Design:', 'Alternatives:', 'Risks:', 'Trivial:']) assert.ok(section.includes(field), field);
});

test('ship puts the approved design in the PR and keeps hard problems current', async () => {
  const dir = await tmpProject();
  await core.init(dir);
  const ship = await read(dir, '.agentkit/workflows/ship.md');
  assert.match(ship, /Brief and design/);
  assert.match(ship, /Goal/);
  assert.match(ship, /Alternatives/);
  assert.match(ship, /docs\/hard-problems\.md/);
  assert.doesNotMatch(ship, /approved in session/i);
});

test('AGENTS.md states where records live: designs in PRs, durable truths in living files', async () => {
  const dir = await tmpProject();
  await core.init(dir);
  const agents = await read(dir, 'AGENTS.md');
  assert.match(agents, /docs\/hard-problems\.md/);
  for (const field of ['Status', 'Problem', 'Approach', 'Solution', 'Tradeoff']) assert.match(agents, new RegExp(field), field);
  assert.match(agents, /pull request|PR description/i);
  assert.doesNotMatch(agents, /docs\/designs/);
});

test('sync renders the six workflows and removes the ones they replace', async () => {
  const dir = await tmpProject();
  await core.init(dir);
  for (const root of ['.claude/skills', '.agents/skills']) {
    assert.deepEqual((await readdir(join(dir, root))).sort(), ['execute', 'migrate', 'plan', 'retro', 'review', 'ship'], root);
  }
});

test('plan is one document with one approval: high risk stops, low risk continues', async () => {
  const dir = await tmpProject();
  await core.init(dir);
  const plan = await read(dir, '.agentkit/workflows/plan.md');
  for (const field of ['Goal', 'Done when', 'Risk', 'Design', 'Alternatives', 'Tests', 'Slices']) {
    assert.match(plan, new RegExp(`^${field}:`, 'm'), field);
  }
  assert.match(plan, /High risk:[^\n]*Stop[^\n]*explicit approval/);
  assert.match(plan, /Low risk:[^\n]*continue/);
  assert.match(plan, /existing contract test[^\n]*own approval/);
  assert.match(plan, /must fail because the behavior is absent/);
  const check = plan.search(/One fresh subagent/);
  assert.ok(check > 0 && check < plan.search(/post the plan/i), 'the check runs before the plan is posted');
  assert.match(plan, /own words/);
  assert.match(plan, /no second round/i);
  assert.match(plan, /pull request/);
});

test('a migration records current behavior before it is planned', async () => {
  const dir = await tmpProject();
  await core.init(dir);
  const migrate = await read(dir, '.agentkit/workflows/migrate.md');
  assert.ok(migrate.search(/Record current behavior, before `plan`/) < migrate.search(/Replace, after the plan is approved/));
  assert.match(migrate, /always high risk/);
  assert.match(migrate, /Do not edit fixtures/);
});

test('retro runs monthly on one speed number and one quality number', async () => {
  const dir = await tmpProject();
  await core.init(dir);
  const retro = await read(dir, '.agentkit/workflows/retro.md');
  assert.match(retro, /median time from PR open to merge/);
  assert.match(retro, /reverted PRs divided by merged PRs/);
  assert.match(retro, /Do not apply without approval/);
});
