import assert from 'node:assert/strict';
import { test } from 'node:test';
import { relativeTime } from '../src/index.js';

const now = new Date('2026-01-10T12:00:00Z');
const at = (ms) => new Date(now.getTime() + ms);

test('relative time', () => {
  assert.equal(relativeTime(at(-10_000), now), 'just now');
  assert.equal(relativeTime(at(-5 * 60_000), now), '5 minutes ago');
  assert.equal(relativeTime(at(-60_000), now), '1 minute ago');
  assert.equal(relativeTime(at(-3 * 86_400_000), now), '3 days ago');
  assert.equal(relativeTime(at(2 * 3_600_000), now), 'in 2 hours');
});
