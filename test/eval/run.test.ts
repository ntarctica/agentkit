import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { parseAgent } from '../../src/eval/agents.ts';
import { listRuns, listTasks, loadRun, mineTask, report, runEval } from '../../src/eval/index.ts';
import type { TrialRecord } from '../../src/types.ts';

const root = mkdtempSync(join(tmpdir(), 'agentkit-eval-'));
after(() => rmSync(root, { recursive: true, force: true }));
const repo = join(root, 'proj');
const evalsDir = join(root, 'evals');
const g = (...args: string[]) =>
  execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], {
    encoding: 'utf8',
  }).trim();

mkdirSync(join(repo, 'src'), { recursive: true });
mkdirSync(join(repo, 'test'));
execFileSync('git', ['init', '-q', repo]);
writeFileSync(join(repo, 'README.md'), 'base\n');
g('add', '-A');
g('commit', '-qm', 'baseline');
const baseSha = g('rev-parse', 'HEAD');
writeFileSync(join(repo, 'src/x.txt'), 'x\n');
writeFileSync(join(repo, 'test/x.test.sh'), 'exit 0\n');
g('add', '-A');
g('commit', '-qm', 'Add x', '-m', 'Body line.');
const sha = g('rev-parse', 'HEAD');

test('parseAgent', () => {
  assert.deepEqual(parseAgent('claude:m-1'), { id: 'claude:m-1', adapter: 'claude', model: 'm-1' });
  assert.deepEqual(parseAgent('cmd:a b:c {workdir}'), { id: 'cmd:a b:c {workdir}', adapter: 'cmd', cmd: 'a b:c {workdir}' });
  assert.equal(parseAgent('fake:flaky').adapter, 'fake');
  assert.throws(() => parseAgent('fake:nope'));
  assert.throws(() => parseAgent('gpt'));
});

test('mine, run, load, report end-to-end', async () => {
  // Grader also requires its own hidden file, proving the restore step.
  const task = await mineTask({ repo, commit: 'HEAD', evalsDir, graderCmd: 'test -f FAKE_PASS && sh test/x.test.sh' });
  assert.equal(task.id, `proj-${sha.slice(0, 7)}`);
  assert.equal(task.base, baseSha);
  assert.equal(task.prompt, 'Goal: Add x\n\nBody line.\n\nDone when: the described change is implemented and existing tests pass.');
  assert.deepEqual(task.scopeFiles, ['src/x.txt', 'test/x.test.sh']);
  assert.deepEqual(task.graderFiles, ['test/x.test.sh']);
  assert.equal(task.timeoutSec, 1800);
  assert.equal(task.meta.source, `git:${repo}@${sha}`);
  assert.equal(readFileSync(join(evalsDir, 'tasks', task.id, 'grader/test/x.test.sh'), 'utf8'), 'exit 0\n');
  assert.deepEqual(await listTasks(evalsDir), [task]);
  await assert.rejects(mineTask({ repo, commit: baseSha, evalsDir, graderCmd: 'true' }), /no parent/);

  const seen: TrialRecord[] = [];
  const hidden =
    'cmd:test ! -e test/x.test.sh && test -s {prompt_file} && test "$(git log --all --oneline | wc -l)" -eq 2 && touch FAKE_PASS other.txt';
  const meta = await runEval({
    evalsDir,
    agents: ['fake:pass', 'fake:fail', 'fake:flaky', hidden].map(parseAgent),
    configs: ['none'],
    trials: 4,
    concurrency: 3,
    onRecord: (r) => seen.push(r),
  });
  assert.ok(meta.finishedAt);
  const runDir = join(evalsDir, 'results', meta.runId);
  const lines = readFileSync(join(runDir, 'records.jsonl'), 'utf8').trimEnd().split('\n');
  assert.equal(lines.length, 16);
  assert.equal(seen.length, 16);
  const { meta: m2, records } = await loadRun(evalsDir, meta.runId);
  assert.deepEqual(m2, meta);
  assert.equal(records.length, 16);
  assert.deepEqual(
    (await listRuns(evalsDir)).map((r) => r.runId),
    [meta.runId],
  );

  const of = (agent: string) => records.filter((r) => r.agent === agent);
  const passes = (agent: string) => of(agent).filter((r) => r.pass).length;
  assert.deepEqual([passes('fake:pass'), passes('fake:fail'), passes('fake:flaky'), passes(hidden)], [4, 0, 2, 4]);
  assert.deepEqual(
    of('fake:flaky')
      .filter((r) => r.pass)
      .map((r) => r.trial)
      .sort(),
    [0, 2],
  );
  for (const r of records) {
    assert.equal(r.error, undefined);
    assert.ok(existsSync(join(runDir, r.transcriptPath)));
  }
  const p = of('fake:pass')[0];
  assert.deepEqual(
    [p.diffFiles, p.diffLines, p.outOfScopeFiles, p.turns, p.costUsd, p.inputTokens, p.outputTokens],
    [1, 0, 0, 1, 0.01, 100, 50],
  );
  assert.deepEqual([of('fake:fail')[0].diffFiles, of('fake:fail')[0].graderExit], [0, 1]);
  assert.deepEqual([of(hidden)[0].diffFiles, of(hidden)[0].outOfScopeFiles], [2, 1]); // other.txt at repo root
  assert.equal(new Set(records.map((r) => r.transcriptPath)).size, 16);
  assert.deepEqual(readdirSync(join(evalsDir, 'workdir')), []);

  const rep = report(records, 2);
  const flaky = rep.cells.find((c) => c.agent === 'fake:flaky');
  assert.deepEqual([flaky?.n, flaky?.passes, flaky?.passAt1], [4, 2, 0.5]);
  assert.ok(Math.abs((flaky?.passHatK ?? 0) - 1 / 6) < 1e-12);
  assert.equal(rep.comparisons.length, 6);
  assert.ok(rep.comparisons.every((c) => !c.significant)); // one task: never significant
});

test('git hook environment does not leak into mining or trials', async () => {
  // `git commit -a` runs hooks with GIT_INDEX_FILE pointing at a temporary index of the caller's repo.
  const bogus = join(root, 'caller-index');
  const saved = { GIT_INDEX_FILE: process.env.GIT_INDEX_FILE, GIT_DIR: process.env.GIT_DIR };
  process.env.GIT_INDEX_FILE = bogus;
  process.env.GIT_DIR = join(root, 'caller.git');
  try {
    const dir = join(root, 'evals-hookenv');
    await mineTask({ repo, commit: sha, evalsDir: dir, graderCmd: 'test -f FAKE_PASS', id: 'hookenv' });
    const meta = await runEval({ evalsDir: dir, agents: [parseAgent('fake:pass')], configs: ['none'], trials: 1 });
    const { records } = await loadRun(dir, meta.runId);
    assert.deepEqual(
      records.map((r) => [r.pass, r.error]),
      [[true, undefined]],
    );
    assert.equal(existsSync(bogus), false);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('trial errors are recorded, not thrown', async () => {
  const dir = join(root, 'evals-bad');
  const task = await mineTask({ repo, commit: sha, evalsDir: dir, graderCmd: 'true', id: 'bad' });
  writeFileSync(join(dir, 'tasks/bad/task.json'), JSON.stringify({ ...task, repo: join(root, 'missing') }));
  const meta = await runEval({ evalsDir: dir, agents: [parseAgent('fake:pass')], configs: ['none'], trials: 2 });
  const { records } = await loadRun(dir, meta.runId);
  assert.equal(records.length, 2);
  assert.ok(records.every((r) => !r.pass && r.error));
  await assert.rejects(
    runEval({ evalsDir: dir, taskIds: ['nope'], agents: [parseAgent('fake:pass')], configs: ['none'], trials: 1 }),
    /unknown task/,
  );
});
