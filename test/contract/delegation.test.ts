// Delegated implementation: the agent the human talks to plans slices and hands them to subagents.
// Claude projects get generated subagent tiers; every project gets the tool-neutral rule.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import * as core from '../../src/core/index.ts';
import { exists, read, tmpProject } from '../core/helpers.ts';

// `key: value` lines between the leading `---` fences.
function frontmatter(text: string): Record<string, string> {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  assert.ok(m, 'frontmatter missing');
  const out: Record<string, string> = {};
  for (const line of m[1].split('\n')) {
    const kv = /^([\w-]+):\s*(.*)$/.exec(line);
    if (kv) out[kv[1]] = kv[2].trim();
  }
  return out;
}

const TIERS = [
  ['implementer', /sonnet/],
  ['implementer-deep', /opus/],
  ['implementer-max', /fable/],
] as const;

test('sync renders three implementer subagents with their model tiers for Claude projects', async () => {
  const dir = await tmpProject();
  await core.init(dir);
  for (const [name, model] of TIERS) {
    const text = await read(dir, `.claude/agents/${name}.md`);
    const fm = frontmatter(text);
    assert.equal(fm.name, name);
    assert.match(fm.model ?? '', model, `${name} model`);
    assert.ok((fm.description ?? '').length > 20, `${name} needs a description saying when to choose it`);
  }
});

test('every implementer follows the same slice rules: tests first, checkpoints, no push, stop and report', async () => {
  const dir = await tmpProject();
  await core.init(dir);
  for (const [name] of TIERS) {
    const body = (await read(dir, `.claude/agents/${name}.md`)).replace(/^---\n[\s\S]*?\n---\n/, '');
    for (const re of [
      /failing test/i,
      /commit/i,
      /verbs\/check/,
      /push/i,
      /pull request|PR/,
      /frozen/i,
      /blocked/i,
      /same failure twice/i,
    ]) {
      assert.match(body, re, `${name}: ${re}`);
    }
    assert.match(body, /status: (done|blocked)/, `${name}: fixed report format`);
  }
});

test('a project without Claude gets no subagent files', async () => {
  const dir = await tmpProject();
  await mkdir(join(dir, '.agentkit'), { recursive: true });
  await writeFile(join(dir, '.agentkit', 'config.json'), '{"tools": ["codex"]}\n');
  await core.init(dir);
  assert.equal(await exists(dir, '.claude/agents/implementer.md'), false);
  assert.ok(await exists(dir, '.agents/skills/execute/SKILL.md'));
});

test('the execute workflow has the slice brief, partial-work check and escalation rule', async () => {
  const dir = await tmpProject();
  await core.init(dir);
  const execute = await read(dir, '.agentkit/workflows/execute.md');
  for (const field of ['Goal', 'Branch', 'Files', 'Test first', 'Frozen', 'Gates', 'Out of scope', 'Stop when']) {
    assert.match(execute, new RegExp(`${field}:`), `brief field ${field}`);
  }
  assert.match(execute, /before (rerunning|re-running)/i, 'partial-work check');
  assert.match(execute, /one tier up|escalat/i);
  assert.match(execute, /at most once/i, 'top tier runs at most once per slice');
  assert.match(execute, /worktree/i, 'parallel slices get their own worktree');
  assert.match(execute, /verbs\/contract/);
});

test('AGENTS.md states the delegation rule; the Claude overlay names the tiers and when to use each', async () => {
  const dir = await tmpProject();
  await core.init(dir);
  const agents = await read(dir, 'AGENTS.md');
  assert.match(agents, /subagent/i);
  assert.match(agents, /slice/i);
  assert.match(agents, /one-line|trivial/i);
  const claude = await read(dir, 'CLAUDE.md');
  for (const [name] of TIERS) assert.match(claude, new RegExp(`\`${name}\``), name);
  assert.match(claude, /concurrency|locking/i);
  assert.match(claude, /migration/i);
  assert.match(claude, /blocked/i);
});
