// Designs live in pull requests, durable truths in living files: the PR's "Brief and design" carries the approved
// design; hard problems are a kit convention; the architecture step runs a fresh comprehension test and design review.
import assert from 'node:assert/strict';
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

test('the architecture step runs a fresh comprehension test and one design review before the human sees the design', async () => {
  const dir = await tmpProject();
  await core.init(dir);
  const arch = await read(dir, '.agentkit/workflows/architecture.md');
  const comprehension = arch.search(/comprehension/i);
  const review = arch.search(/design review/i);
  const post = arch.search(/Post the design/i);
  assert.ok(comprehension > 0, 'comprehension test');
  assert.ok(review > 0, 'design review');
  assert.ok(comprehension < post && review < post, 'both run before the design is posted');
  assert.match(arch, /fresh/i);
  assert.match(arch, /restate|own words|paraphrase/i);
  assert.match(arch, /once|no second|one round/i);
  assert.match(arch, /pull request|PR description/i);
});
