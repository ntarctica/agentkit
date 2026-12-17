// Delegated implementation: the agent the human talks to plans slices and hands them to subagents.
// Claude projects get one implementer subagent; every project gets the tool-neutral rule.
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

test('sync renders one implementer subagent on the session model for Claude projects', async () => {
  const dir = await tmpProject();
  await core.init(dir);
  const fm = frontmatter(await read(dir, '.claude/agents/implementer.md'));
  assert.equal(fm.name, 'implementer');
  assert.equal(fm.model, 'inherit');
  assert.ok((fm.description ?? '').length > 20, 'description says when to use it');
  for (const old of ['implementer-deep', 'implementer-max']) assert.equal(await exists(dir, `.claude/agents/${old}.md`), false, old);
});

test('the implementer follows the slice rules: tests first, checkpoints, no push, stop and report', async () => {
  const dir = await tmpProject();
  await core.init(dir);
  const body = (await read(dir, '.claude/agents/implementer.md')).replace(/^---\n[\s\S]*?\n---\n/, '');
  for (const re of [/failing test/i, /commit/i, /verbs\/check/, /push/i, /pull request|PR/, /frozen/i, /blocked/i, /same failure twice/i]) {
    assert.match(body, re, String(re));
  }
  assert.match(body, /status: (done|blocked)/, 'fixed report format');
});

test('a project without Claude gets no subagent files', async () => {
  const dir = await tmpProject();
  await mkdir(join(dir, '.agentkit'), { recursive: true });
  await writeFile(join(dir, '.agentkit', 'config.json'), '{"tools": ["codex"]}\n');
  await core.init(dir);
  assert.equal(await exists(dir, '.claude/agents/implementer.md'), false);
  assert.ok(await exists(dir, '.agents/skills/execute/SKILL.md'));
});

test('the execute workflow has the slice brief, partial-work check, parallel rule and blocked rule', async () => {
  const dir = await tmpProject();
  await core.init(dir);
  const execute = await read(dir, '.agentkit/workflows/execute.md');
  for (const field of ['Goal', 'Branch', 'Files', 'Test first', 'Frozen', 'Gates', 'Out of scope', 'Stop when']) {
    assert.match(execute, new RegExp(`${field}:`), `brief field ${field}`);
  }
  assert.match(execute, /before (rerunning|re-running)/i, 'partial-work check');
  assert.match(execute, /at most once/i, 'a blocked slice is taken over at most once');
  assert.match(execute, /only coordinator/i);
  assert.match(execute, /In parallel[^\n]*share no bottleneck/i, 'only independent slices run in parallel');
  assert.match(execute, /worktree/i, 'parallel slices get their own worktree');
  assert.match(execute, /verbs\/contract/);
});

test('AGENTS.md states the delegation rule; the Claude overlay names the implementer', async () => {
  const dir = await tmpProject();
  await core.init(dir);
  const agents = await read(dir, 'AGENTS.md');
  assert.match(agents, /subagent/i);
  assert.match(agents, /slice/i);
  assert.match(agents, /one-line|trivial/i);
  assert.match(await read(dir, 'CLAUDE.md'), /`implementer`/);
});
