import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bootstrapPairedDiff, median, passAtK, passHatK, wilson } from '../../src/eval/stats.ts';

const near = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} !~ ${b}`);

test('wilson', () => {
  const [lo, hi] = wilson(5, 10);
  near(lo, 0.2366, 1e-3);
  near(hi, 0.7634, 1e-3);
  assert.equal(wilson(0, 10)[0], 0);
  near(wilson(0, 10)[1], 0.2775, 1e-3);
  assert.equal(wilson(10, 10)[1], 1);
  assert.deepEqual(wilson(0, 0), [0, 1]);
});

test('passAtK / passHatK', () => {
  assert.equal(passHatK(5, 5, 3), 1);
  near(passHatK(5, 4, 3), 0.4);
  near(passAtK(5, 1, 1), 0.2);
  near(passAtK(5, 1, 3), 0.6); // 1 - C(4,3)/C(5,3)
  assert.equal(passHatK(5, 2, 3), 0);
  near(passHatK(2, 2, 3), 1); // n < k -> k = n
  near(passAtK(2, 1, 3), 1);
  assert.equal(passAtK(0, 0, 3), 0);
});

test('median', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
});

test('bootstrapPairedDiff', () => {
  const a = [1, 0.5, 0.75, 1, 0.25, 0, 1, 0.5];
  const b = [0.5, 0.5, 0.25, 0, 0.25, 0.25, 0.75, 0];
  const r1 = bootstrapPairedDiff(a, b, 2000, 7);
  assert.deepEqual(bootstrapPairedDiff(a, b, 2000, 7), r1);
  near(r1.meanDiff, 0.3125);
  assert.ok(r1.ci95[0] <= r1.meanDiff && r1.meanDiff <= r1.ci95[1]);
  assert.deepEqual(bootstrapPairedDiff(a, a), { meanDiff: 0, ci95: [0, 0] });
  assert.throws(() => bootstrapPairedDiff([1], [1, 2]));
});
