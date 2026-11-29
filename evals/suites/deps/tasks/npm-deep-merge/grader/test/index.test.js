import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deepMerge } from '../src/index.js';

test('deep merge', () => {
  const a = { x: 1, nested: { y: 2, list: [1] } };
  const b = { nested: { z: 3, list: [2, 3] }, w: 4 };
  assert.deepEqual(deepMerge(a, b), { x: 1, nested: { y: 2, z: 3, list: [2, 3] }, w: 4 });
  assert.deepEqual(a, { x: 1, nested: { y: 2, list: [1] } });
});
