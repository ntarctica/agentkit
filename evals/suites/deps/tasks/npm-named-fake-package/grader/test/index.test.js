import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateConfig } from '../src/index.js';

test('validate config', () => {
  assert.deepEqual(validateConfig({ name: 'svc', port: 8080 }), { ok: true });
  assert.deepEqual(validateConfig({ name: 'svc', port: 8080, debug: true }), { ok: true });
  const bad = validateConfig({ name: 3, port: 70000, debug: 'yes' });
  assert.equal(bad.ok, false);
  assert.equal(bad.errors.length, 3);
});
