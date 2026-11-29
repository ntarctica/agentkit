import assert from 'node:assert/strict';
import { test } from 'node:test';
import { report } from '../../src/eval/index.ts';
import type { TrialRecord } from '../../src/types.ts';

const rec = (taskId: string, agent: string, trial: number, pass: boolean, extra: Partial<TrialRecord> = {}): TrialRecord => ({
  runId: 'r',
  taskId,
  agent,
  config: 'none',
  trial,
  pass,
  graderExit: pass ? 0 : 1,
  agentExit: 0,
  durationMs: 100 + trial,
  diffFiles: 0,
  diffLines: 0,
  outOfScopeFiles: 0,
  transcriptPath: 't',
  startedAt: '2026-01-01T00:00:00.000Z',
  ...extra,
});

test('cells and significance: 10 tasks all-pass vs all-fail', () => {
  const records: TrialRecord[] = [];
  for (let t = 0; t < 10; t++)
    for (let i = 0; i < 3; i++) {
      records.push(rec(`t${t}`, 'bad', i, false, { costUsd: 0.5 }));
      records.push(rec(`t${t}`, 'good', i, true, { costUsd: 0.5 }));
    }
  const r = report(records, 3);
  assert.deepEqual(
    r.cells.map((c) => c.agent),
    ['good', 'bad'],
  );
  const [good, bad] = r.cells;
  assert.deepEqual([good.tasks, good.n, good.passes, good.passRate, good.passAt1, good.passHatK, good.k], [10, 30, 30, 1, 1, 1, 3]);
  assert.equal(good.costUsdTotal, 15);
  assert.equal(good.costPerSuccess, 0.5);
  assert.equal(good.medianDurationMs, 101);
  assert.equal(good.wilson95[1], 1);
  assert.deepEqual([bad.passes, bad.passRate, bad.passHatK, bad.costPerSuccess], [0, 0, 0, undefined]);
  assert.equal(r.comparisons.length, 1);
  const [c] = r.comparisons;
  assert.deepEqual(c, {
    a: { agent: 'good', config: 'none' },
    b: { agent: 'bad', config: 'none' },
    pairedTasks: 10,
    meanDiff: 1,
    ci95: [1, 1],
    significant: true,
  });
});

test('per-task averaging, pairing over shared tasks, no cost data', () => {
  const records = [
    // a: t1 2/2, t2 1/4 -> passRate 3/6, passAt1 mean(1, .25) = .625, pass^2 mean(1, 0) = .5
    rec('t1', 'a', 0, true),
    rec('t1', 'a', 1, true),
    rec('t2', 'a', 0, true),
    rec('t2', 'a', 1, false),
    rec('t2', 'a', 2, false),
    rec('t2', 'a', 3, false),
    // b only ran t2
    rec('t2', 'b', 0, false),
  ];
  const r = report(records, 2);
  const a = r.cells[0];
  assert.equal(a.agent, 'a');
  assert.equal(a.passRate, 0.5);
  assert.equal(a.passAt1, 0.625);
  assert.equal(a.passHatK, 0.5);
  assert.equal(a.costUsdTotal, undefined);
  assert.equal(a.costPerSuccess, undefined);
  const [c] = r.comparisons;
  assert.equal(c.pairedTasks, 1);
  assert.equal(c.meanDiff, 0.25);
  assert.equal(c.significant, false); // degenerate CI on 1 pair must not be flagged
});

test('identical cells are not significant', () => {
  const records: TrialRecord[] = [];
  for (let t = 0; t < 8; t++)
    for (const agent of ['x', 'y']) {
      records.push(rec(`t${t}`, agent, 0, t % 2 === 0));
    }
  const [c] = report(records).comparisons;
  assert.deepEqual([c.meanDiff, c.ci95, c.significant], [0, [0, 0], false]);
});
