// The glob matcher decides which changed files are high risk, so a wrong match lets a PR merge itself.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matches } from '../../src/github/glob.ts';

test('**/ matches any depth, including none', () => {
  for (const path of ['Dockerfile', 'app/Dockerfile', 'a/b/Dockerfile']) assert.equal(matches(path, '**/Dockerfile'), true, path);
  assert.equal(matches('migrations/1.sql', '**/migrations/**'), true);
  assert.equal(matches('db/migrations/a/1.sql', '**/migrations/**'), true);
  assert.equal(matches('MyDockerfile', '**/Dockerfile'), false);
});

test('* and ? stay within one path segment', () => {
  assert.equal(matches('src/a.ts', 'src/*.ts'), true);
  assert.equal(matches('src/x/a.ts', 'src/*.ts'), false);
  assert.equal(matches('src/a.ts', 'src/?.ts'), true);
  assert.equal(matches('src/ab.ts', 'src/?.ts'), false);
});

test('a pattern without wildcards matches that path and everything below it', () => {
  assert.equal(matches('infra', 'infra'), true);
  assert.equal(matches('infra/a/b.tf', 'infra'), true);
  assert.equal(matches('infrastructure/b.tf', 'infra'), false);
  assert.equal(matches('packageXjson', 'package.json'), false);
});
