// The TOML parser must not follow __proto__ to Object.prototype, and keys named like Object.prototype members
// are ordinary keys. test/core/build.test.ts keeps src/core/toml.ts identical to kit/bin/toml.ts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseToml, TomlError } from '../../src/core/toml.ts';

const clean = () => {
  const probe: Record<string, unknown> = {};
  for (const k of ['workspace', 'x', 'b', 'polluted']) assert.equal(probe[k], undefined, `Object.prototype.${k}`);
};

test('a [__proto__] header is an own table, not Object.prototype', () => {
  const doc = parseToml('[__proto__]\nworkspace = true\n\n[dependencies]\nrand = { git = "https://x" }\n');
  clean();
  assert.ok(Object.hasOwn(doc, '__proto__'));
  assert.deepEqual({ ...(doc.__proto__ as object) }, { workspace: true });
  const deps = doc.dependencies as Record<string, Record<string, unknown>>;
  assert.equal(deps.rand.workspace, undefined);
  assert.equal(deps.rand.git, 'https://x');
});

test('__proto__ in dotted keys, inline tables and arrays of tables stays own', () => {
  const doc = parseToml('a.__proto__.b = 1\nc = { __proto__ = { x = 2 } }\n[[__proto__]]\npolluted = 3\n[d.__proto__]\npolluted = 4\n');
  clean();
  assert.equal(((doc.a as Record<string, Record<string, unknown>>).__proto__ as Record<string, unknown>).b, 1);
  assert.equal(((doc.c as Record<string, Record<string, unknown>>).__proto__ as Record<string, unknown>).x, 2);
  assert.ok(Array.isArray(doc.__proto__));
});

test('constructor, toString and hasOwnProperty are ordinary keys', () => {
  const doc = parseToml(
    '[dependencies]\nconstructor = "1"\ntoString = "2"\nhasOwnProperty = { version = "3" }\n\n[constructor]\nvalueOf = 4\n',
  );
  const deps = doc.dependencies as Record<string, unknown>;
  assert.equal(deps.constructor, '1');
  assert.equal(deps.toString, '2');
  assert.deepEqual({ ...(deps.hasOwnProperty as object) }, { version: '3' });
  assert.equal((doc.constructor as unknown as Record<string, unknown>).valueOf, 4);
  assert.deepEqual(Object.keys(deps), ['constructor', 'toString', 'hasOwnProperty']);
});

test('duplicate keys still fail, including Object.prototype names', () => {
  assert.throws(() => parseToml('a = 1\na = 2\n'), TomlError);
  assert.throws(() => parseToml('toString = 1\ntoString = 2\n'), TomlError);
});
