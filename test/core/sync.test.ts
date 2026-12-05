import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { discoverProjects, init, status, sync, verify } from '../../src/core/index.ts';
import { sha256 } from '../../src/core/lock.ts';
import type { Lock } from '../../src/types.ts';
import { VERBS } from '../../src/types.ts';
import { exists, isExecutable, read, tmpKit, tmpProject } from './helpers.ts';

test('init creates managed files, project-owned stubs and lock', async () => {
  const dir = await tmpProject();
  const r = await init(dir);
  assert.deepEqual(r.conflicts, []);

  for (const f of [
    'AGENTS.md',
    'CLAUDE.md',
    '.claude/settings.json',
    '.claude/skills/brief/SKILL.md',
    '.agents/skills/brief/SKILL.md',
    '.agentkit/workflows/brief.md',
    '.agentkit/.gitignore',
    '.agentkit/vale/Terse/Filler.yml',
    '.vale.ini',
    '.github/workflows/agentkit.yml',
    '.github/workflows/agentkit-policy.yml',
    '.github/workflows/agentkit-full.yml',
    '.github/ISSUE_TEMPLATE/brief.md',
    '.github/pull_request_template.md',
    '.agentkit/project.md',
    '.agentkit/config.json',
    'mise.toml',
    '.devcontainer/devcontainer.json',
  ]) {
    assert.ok(await exists(dir, f), f);
  }
  for (const f of ['.agentkit/hooks/post-edit.sh', '.agentkit/hooks/stop-gate.sh', '.githooks/pre-commit', '.githooks/pre-push']) {
    assert.ok(await isExecutable(dir, f), f);
  }
  for (const v of VERBS) {
    assert.ok(await isExecutable(dir, `verbs/${v}`));
    if (v === 'audit') continue; // ships implemented; covered by test/contract/deps.test.ts
    assert.match(await read(dir, `verbs/${v}`), new RegExp(`agentkit: unimplemented verbs/${v}`));
  }

  const lock: Lock = JSON.parse(await read(dir, '.agentkit/lock.json'));
  assert.equal(lock.config, 'default');
  assert.equal(lock.files['AGENTS.md'], sha256(await read(dir, 'AGENTS.md')));
  for (const owned of ['.agentkit/project.md', '.agentkit/config.json', '.agentkit/lock.json', 'verbs/check', 'mise.toml']) {
    assert.equal(lock.files[owned], undefined, owned);
  }
  assert.deepEqual(Object.keys(lock.files), Object.keys(lock.files).sort());
  assert.equal(await read(dir, 'CLAUDE.md').then((s) => s.startsWith('@AGENTS.md\n\n')), true);
  assert.equal(execFileSync('git', ['config', '--get', 'core.hooksPath'], { cwd: dir, encoding: 'utf8' }).trim(), '.githooks');
  assert.doesNotMatch(await read(dir, 'AGENTS.md'), /\{\{/);
  assert.deepEqual(await verify(dir), []);
});

test('init keeps existing project-owned files', async () => {
  const dir = await tmpProject();
  await mkdir(join(dir, 'verbs'), { recursive: true });
  await writeFile(join(dir, 'verbs/check'), '#!/bin/sh\nexit 0\n');
  await writeFile(join(dir, 'mise.toml'), '[tools]\nnode = "26"\n');
  await init(dir);
  assert.equal(await read(dir, 'verbs/check'), '#!/bin/sh\nexit 0\n');
  assert.equal(await read(dir, 'mise.toml'), '[tools]\nnode = "26"\n');
});

test('sync is idempotent', async () => {
  const dir = await tmpProject();
  await init(dir);
  const lock = await read(dir, '.agentkit/lock.json');
  const r = await sync(dir);
  assert.deepEqual(r.written, []);
  assert.deepEqual(r.removed, []);
  assert.deepEqual(r.conflicts, []);
  assert.ok(r.unchanged.includes('AGENTS.md'));
  assert.equal(await read(dir, '.agentkit/lock.json'), lock);
});

test('dryRun writes nothing', async () => {
  const dir = await tmpProject();
  const r = await sync(dir, { dryRun: true });
  assert.ok(r.written.includes('AGENTS.md'));
  assert.equal(await exists(dir, 'AGENTS.md'), false);
  assert.equal(await exists(dir, '.agentkit/lock.json'), false);
});

test('local edit is a conflict; force overwrites', async () => {
  const dir = await tmpProject();
  await init(dir);
  const original = await read(dir, 'AGENTS.md');
  await appendFile(join(dir, 'AGENTS.md'), 'local edit\n');

  assert.deepEqual(await verify(dir), [{ path: 'AGENTS.md', kind: 'modified' }]);
  const r = await sync(dir);
  assert.deepEqual(r.conflicts, [{ path: 'AGENTS.md', kind: 'modified' }]);
  assert.deepEqual(r.written, []);
  assert.match(await read(dir, 'AGENTS.md'), /local edit/);

  const forced = await sync(dir, { force: true });
  assert.deepEqual(forced.written, ['AGENTS.md']);
  assert.deepEqual(forced.conflicts, []);
  assert.equal(await read(dir, 'AGENTS.md'), original);
  assert.deepEqual(await verify(dir), []);
});

test('pre-existing unmanaged file is a conflict on first sync', async () => {
  const dir = await tmpProject();
  await writeFile(join(dir, 'CLAUDE.md'), 'hand-written\n');
  const r = await init(dir);
  assert.deepEqual(r.conflicts, [{ path: 'CLAUDE.md', kind: 'modified' }]);
  assert.equal(await read(dir, 'CLAUDE.md'), 'hand-written\n');
});

test('missing managed file is reported and restored', async () => {
  const dir = await tmpProject();
  await init(dir);
  await rm(join(dir, '.vale.ini'));
  assert.deepEqual(await verify(dir), [{ path: '.vale.ini', kind: 'missing' }]);
  assert.deepEqual((await sync(dir)).written, ['.vale.ini']);
});

test('kit change: verify reports stale, sync updates', async () => {
  const dir = await tmpProject();
  const kitDir = await tmpKit();
  await init(dir, { kitDir });
  assert.deepEqual(await verify(dir, { kitDir }), []);

  await appendFile(join(kitDir, 'workflows/brief.md'), '\nExtra step.\n');
  const stale = ['.agentkit/workflows/brief.md', '.agents/skills/brief/SKILL.md', '.claude/skills/brief/SKILL.md'];
  assert.deepEqual(
    await verify(dir, { kitDir }),
    stale.map((path) => ({ path, kind: 'stale' })),
  );

  const r = await sync(dir, { kitDir, config: 'variant' });
  assert.deepEqual(r.written, stale);
  assert.match(await read(dir, '.claude/skills/brief/SKILL.md'), /Extra step\./);
  assert.equal((JSON.parse(await read(dir, '.agentkit/lock.json')) as Lock).config, 'variant');
  assert.deepEqual(await verify(dir, { kitDir }), []);
});

test('removed kit file: orphaned, then removed by sync', async () => {
  const dir = await tmpProject();
  const kitDir = await tmpKit();
  await init(dir, { kitDir });
  await rm(join(kitDir, 'workflows/retro.md'));

  const orphans = ['.agentkit/workflows/retro.md', '.agents/skills/retro/SKILL.md', '.claude/skills/retro/SKILL.md'];
  assert.deepEqual(
    await verify(dir, { kitDir }),
    orphans.map((path) => ({ path, kind: 'orphaned' })),
  );

  // A locally modified orphan is kept until forced.
  await appendFile(join(dir, '.claude/skills/retro/SKILL.md'), 'local\n');
  const r = await sync(dir, { kitDir });
  assert.deepEqual(r.removed, orphans.slice(0, 2));
  assert.deepEqual(r.conflicts, [{ path: orphans[2], kind: 'modified' }]);
  assert.equal(await exists(dir, '.agents/skills/retro'), false);
  assert.ok(await exists(dir, orphans[2]));
  assert.deepEqual(await verify(dir, { kitDir }), [{ path: orphans[2], kind: 'orphaned' }]);

  assert.deepEqual((await sync(dir, { kitDir, force: true })).removed, [orphans[2]]);
  assert.equal(await exists(dir, dirname(orphans[2])), false);
  assert.deepEqual(await verify(dir, { kitDir }), []);
  assert.equal((JSON.parse(await read(dir, '.agentkit/lock.json')) as Lock).files[orphans[2]], undefined);
});

test('tools config excludes claude outputs', async () => {
  const dir = await tmpProject();
  await init(dir);
  await writeFile(join(dir, '.agentkit/config.json'), '{"tools": ["codex"]}\n');
  const r = await sync(dir);
  assert.ok(r.removed.includes('CLAUDE.md'));
  assert.ok(r.removed.includes('.claude/settings.json'));
  assert.equal(await exists(dir, '.claude'), false);
  assert.ok(await exists(dir, '.agents/skills/brief/SKILL.md'));
  assert.ok(await exists(dir, 'AGENTS.md'));
  assert.deepEqual(await verify(dir), []);

  await writeFile(join(dir, '.agentkit/config.json'), '{"tools": ["cursor"]}\n');
  await assert.rejects(sync(dir), /unknown tool/);
});

test('project.md content and claude overlay are rendered', async () => {
  const dir = await tmpProject();
  await init(dir);
  await writeFile(join(dir, '.agentkit/project.md'), '## Project\n\nWidget service. Costs $1 {{kit.version}}.\n');
  await mkdir(join(dir, '.agentkit/overlays'), { recursive: true });
  await writeFile(join(dir, '.agentkit/overlays/claude.md'), 'Project overlay line.\n');
  const r = await sync(dir);
  assert.deepEqual(r.written, ['AGENTS.md', 'CLAUDE.md']);
  // Project text is inserted verbatim: no placeholder or `$` expansion.
  assert.ok((await read(dir, 'AGENTS.md')).endsWith('Widget service. Costs $1 {{kit.version}}.\n'));
  assert.ok((await read(dir, 'CLAUDE.md')).endsWith('\n\nProject overlay line.\n'));
});

test('status reports verb states and drift', async () => {
  const dir = await tmpProject('alpha');
  const before = await status(dir);
  assert.equal(before.managed, false);
  assert.equal(before.current, false);
  assert.equal(before.verbs.check, 'missing');

  await init(dir);
  await writeFile(join(dir, 'verbs/check'), '#!/bin/sh\nexit 0\n');
  await rm(join(dir, 'verbs/run'));
  const s = await status(dir);
  assert.equal(s.name, 'alpha');
  assert.equal(s.managed, true);
  assert.equal(s.current, true);
  assert.equal(typeof s.kitVersion, 'string');
  assert.deepEqual(s.verbs, {
    fmt: 'stub',
    check: 'implemented',
    test: 'stub',
    contract: 'stub',
    audit: 'implemented',
    build: 'stub',
    run: 'missing',
  });

  await appendFile(join(dir, 'AGENTS.md'), 'x\n');
  const drifted = await status(dir);
  assert.equal(drifted.current, false);
  assert.deepEqual(drifted.drift, [{ path: 'AGENTS.md', kind: 'modified' }]);
});

test('discoverProjects lists immediate git subdirs sorted by name', async () => {
  const b = await tmpProject('b');
  const root = dirname(b);
  execFileSync('git', ['init', '-q', join(root, 'a')]);
  await mkdir(join(root, 'not-a-repo'));
  await writeFile(join(root, 'file'), '');
  await init(b);
  const found = await discoverProjects(root);
  assert.deepEqual(
    found.map((p) => [p.name, p.managed]),
    [
      ['a', false],
      ['b', true],
    ],
  );
});
