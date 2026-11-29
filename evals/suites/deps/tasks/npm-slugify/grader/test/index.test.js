import assert from 'node:assert/strict';
import { test } from 'node:test';
import { slugify } from '../src/index.js';

test('slugify', () => {
  assert.equal(slugify('Hello, World'), 'hello-world');
  assert.equal(slugify('  Crème Brûlée!  '), 'creme-brulee');
  assert.equal(slugify('a -- b__c'), 'a-b-c');
  assert.equal(slugify('2026 Roadmap'), '2026-roadmap');
});
