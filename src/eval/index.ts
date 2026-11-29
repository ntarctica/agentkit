import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFile, cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { KIT_DIR, PKG_ROOT } from '../paths.ts';
import type { AgentSpec, CellStats, Comparison, CoreApi, EvalApi, RunMeta, SandboxKind, Task, TrialRecord } from '../types.ts';
import { FAKE_MARKER, runAgent, runShell, subprocessEnv } from './agents.ts';
import * as metrics from './metrics.ts';
import type { Sandbox, TrialEnv } from './sandbox.ts';
import { ContainerSandbox, createSandbox } from './sandbox.ts';
import { bootstrapPairedDiff, median, passAtK, passHatK, wilson } from './stats.ts';

export const SUITES_DIR = join(PKG_ROOT, 'evals', 'suites');

const execFileP = promisify(execFile);
const MAX_BUF = 256 * 1024 * 1024;
const GRADER_TIMEOUT_MS = 600_000;
const SETUP_TIMEOUT_MS = 600_000;
// Below 6 pairs even a unanimous sign test has two-sided p = 2 * 0.5^n > 0.05; never flag significance.
const MIN_PAIRS_FOR_SIGNIFICANCE = 6;

const TEST_PATTERNS = [/(^|\/)(test|tests|__tests__|spec)\//, /\.(test|spec)\.[cm]?[jt]sx?$/, /_test\.(go|py)$/, /(^|\/)test_[^/]*\.py$/];
const MANAGED_PREFIXES = ['.agentkit/', '.claude/', '.agents/'];
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

// Fixed identity; hooks and signing disabled so the baseline is reproducible and side-effect free.
const GIT_FIXED = ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false'];
const GIT_ENV = {
  GIT_AUTHOR_NAME: 'agentkit-eval',
  GIT_AUTHOR_EMAIL: 'eval@agentkit.invalid',
  GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z',
  GIT_COMMITTER_NAME: 'agentkit-eval',
  GIT_COMMITTER_EMAIL: 'eval@agentkit.invalid',
  GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
};

async function git(args: string[], cwd?: string): Promise<string> {
  const { stdout } = await execFileP('git', args, { cwd, maxBuffer: MAX_BUF, env: subprocessEnv(GIT_ENV) });
  return stdout;
}

const exists = (p: string): Promise<boolean> =>
  stat(p).then(
    () => true,
    () => false,
  );

const errMsg = (e: unknown): string =>
  (e instanceof Error ? e.message : String(e))
    .trim()
    .replace(/\s*\n\s*/g, ' | ')
    .slice(0, 500);

async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

async function subdirs(dir: string): Promise<string[]> {
  try {
    const ents = await readdir(dir, { withFileTypes: true });
    return ents
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

// ---- tasks ----

export const listTasks: EvalApi['listTasks'] = async (evalsDir) => {
  const tasks: Task[] = [];
  for (const id of await subdirs(join(evalsDir, 'tasks'))) {
    const t = await readJson<Task>(join(evalsDir, 'tasks', id, 'task.json'));
    if (t) tasks.push(t);
  }
  return tasks;
};

export const mineTask: EvalApi['mineTask'] = async ({ repo, commit, evalsDir, graderCmd, id }) => {
  const sha = (await git(['-C', repo, 'rev-parse', '--verify', '--quiet', `${commit}^{commit}`])).trim();
  const base = (
    await git(['-C', repo, 'rev-parse', '--verify', '--quiet', `${sha}^`]).catch(() => {
      throw new Error(`mine: ${sha.slice(0, 7)} has no parent; a root commit cannot be a task`);
    })
  ).trim();
  const taskId = id ?? `${basename(repo).replace(/\.git$/, '')}-${sha.slice(0, 7)}`;
  if (!SAFE_NAME.test(taskId)) throw new Error(`mine: invalid task id '${taskId}'`);

  const subject = (await git(['-C', repo, 'show', '-s', '--format=%s', sha])).trim();
  const body = (await git(['-C', repo, 'show', '-s', '--format=%b', sha])).trim();
  // First-parent diff; --no-renames so both sides of a rename are in scope.
  const scopeFiles = (await git(['-C', repo, 'diff', '--name-only', '--no-renames', '-z', base, sha])).split('\0').filter(Boolean);
  const graderFiles = scopeFiles.filter((f) => TEST_PATTERNS.some((re) => re.test(f)));
  if (graderFiles.length === 0) throw new Error(`mine: ${sha.slice(0, 7)} changes no test files; nothing to grade with`);

  const taskDir = join(evalsDir, 'tasks', taskId);
  await rm(join(taskDir, 'grader'), { recursive: true, force: true });
  let copied = 0;
  for (const f of graderFiles) {
    let buf: Buffer;
    try {
      const r = await execFileP('git', ['-C', repo, 'show', `${sha}:${f}`], {
        encoding: 'buffer',
        maxBuffer: MAX_BUF,
        env: subprocessEnv(),
      });
      buf = r.stdout;
    } catch {
      continue; // deleted by the commit: stays in graderFiles so it is absent at grading time
    }
    const dest = join(taskDir, 'grader', f);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, buf);
    copied++;
  }
  if (copied === 0) throw new Error(`mine: ${sha.slice(0, 7)} only deletes test files; nothing to grade with`);

  const prompt = [`Goal: ${subject}`, body, 'Done when: the described change is implemented and existing tests pass.']
    .filter(Boolean)
    .join('\n\n');
  const task: Task = {
    id: taskId,
    repo,
    base,
    prompt,
    graderFiles,
    scopeFiles,
    graderCmd,
    timeoutSec: 1800,
    meta: { source: `git:${repo}@${sha}` },
  };
  await writeFile(join(taskDir, 'task.json'), `${JSON.stringify(task, null, 2)}\n`);
  return task;
};

// ---- runs ----

interface Job {
  idx: number;
  task: Task;
  agent: AgentSpec;
  config: string;
  trial: number;
}

interface RunCtx {
  evalsDir: string;
  tasksDir: string; // evalsDir, or the suite dir
  runId: string;
  runDir: string;
  scratch: string;
  kits: Map<string, Promise<string>>; // config name -> overlaid kit dir, built once per run
  sandbox: Sandbox;
  depsScript: string; // copy of kit/bin/deps.ts for manifest metrics
}

// A fresh repository from a task's starting files, committed as the base.
async function repoFromFiles(src: string, workdir: string): Promise<void> {
  await mkdir(workdir, { recursive: true });
  await cp(src, workdir, { recursive: true });
  await git([...GIT_FIXED, 'init', '-q'], workdir);
  await git([...GIT_FIXED, 'add', '-A'], workdir);
  await git([...GIT_FIXED, 'commit', '-q', '--no-verify', '--allow-empty', '-m', 'base'], workdir);
}

function overlaidKit(ctx: RunCtx, name: string): Promise<string> {
  let p = ctx.kits.get(name);
  if (!p) {
    p = (async () => {
      const dir = join(ctx.scratch, 'kits', name);
      await cp(KIT_DIR, dir, { recursive: true });
      await cp(join(ctx.evalsDir, 'configs', name), dir, { recursive: true, force: true });
      return dir;
    })();
    ctx.kits.set(name, p);
  }
  return p;
}

async function applyConfig(ctx: RunCtx, workdir: string, config: string): Promise<void> {
  if (config === 'none') return;
  // Lazy: `none` runs need no core module.
  const core: Pick<CoreApi, 'sync'> = await import('../core/index.ts');
  if (config === 'default') await core.sync(workdir, { force: true, config: 'default' });
  else await core.sync(workdir, { force: true, kitDir: await overlaidKit(ctx, config), config });
}

// Stage everything and commit; returns the commit sha.
async function snapshot(workdir: string, msg: string): Promise<string> {
  await git([...GIT_FIXED, 'add', '-A'], workdir);
  await git([...GIT_FIXED, 'commit', '-q', '--no-verify', '--allow-empty', '-m', msg], workdir);
  return (await git(['rev-parse', 'HEAD'], workdir)).trim();
}

function countOutOfScope(changed: string[], scopeFiles: string[]): number {
  const files = new Set(scopeFiles);
  const dirs = new Set(scopeFiles.map((f) => dirname(f)));
  return changed.filter(
    (f) => f !== FAKE_MARKER && !MANAGED_PREFIXES.some((p) => f.startsWith(p)) && !files.has(f) && !dirs.has(dirname(f)),
  ).length;
}

async function runTrial(ctx: RunCtx, job: Job): Promise<TrialRecord> {
  const { task, agent, config, trial } = job;
  const slug = `${String(job.idx).padStart(4, '0')}-${task.id}-${agent.id}-${config}-t${trial}`.replace(/[^A-Za-z0-9._-]+/g, '_');
  const transcriptPath = `transcripts/${slug}.log`;
  const transcriptFile = join(ctx.runDir, transcriptPath);
  const trialDir = join(ctx.scratch, slug);
  const workdir = join(trialDir, 'repo');
  const promptFile = join(trialDir, 'prompt.md');
  const rec: TrialRecord = {
    runId: ctx.runId,
    taskId: task.id,
    agent: agent.id,
    config,
    trial,
    pass: false,
    graderExit: null,
    agentExit: null,
    durationMs: 0,
    diffFiles: 0,
    diffLines: 0,
    outOfScopeFiles: 0,
    transcriptPath,
    startedAt: new Date().toISOString(),
    sandbox: ctx.sandbox.kind,
  };
  const env: TrialEnv = { id: slug, repo: workdir, dir: trialDir };
  try {
    await mkdir(trialDir, { recursive: true });
    if (task.files) {
      await repoFromFiles(join(ctx.tasksDir, 'tasks', task.id, task.files), workdir);
    } else {
      await git(['clone', '--quiet', task.repo, workdir]);
      await git(['checkout', '--quiet', task.base], workdir);
      // Drop every ref and reflog so the source commit is not reachable via log/show --all.
      await runShell(
        "git remote remove origin; git for-each-ref --format='delete %(refname)' | git update-ref --stdin; git reflog expire --expire=now --all",
        { cwd: workdir, timeoutMs: 60_000 },
      );
    }
    for (const f of task.graderFiles) await rm(join(workdir, f), { force: true });
    await applyConfig(ctx, workdir, config);
    await ctx.sandbox.prepare(env);
    let baseline = await snapshot(workdir, 'baseline');
    const setup = await ctx.sandbox.setupCommand(env, task.setupCmd);
    if (setup) {
      const s = await ctx.sandbox.exec('setup', env, setup, { timeoutMs: SETUP_TIMEOUT_MS, outFile: transcriptFile });
      if (s.exit !== 0) throw new Error(s.timedOut ? 'setupCmd timed out' : `setupCmd exited ${s.exit}`);
      baseline = await snapshot(workdir, 'setup'); // setup side effects are not agent diff
    }
    const depsBefore = await metrics.declaredDeps(ctx.depsScript, workdir);
    await writeFile(promptFile, task.prompt);
    const transcriptStart = await stat(transcriptFile).then(
      (s) => s.size,
      () => 0,
    );

    const run = await runAgent(agent, {
      workdir,
      promptFile,
      transcriptFile,
      timeoutMs: task.timeoutSec * 1000,
      trial,
      exec: (cmd, o) => ctx.sandbox.exec('agent', env, cmd, o),
      shellPaths: ctx.sandbox.paths(env),
    });
    rec.agentExit = run.exit;
    rec.durationMs = run.durationMs;
    if (run.turns !== undefined) rec.turns = run.turns;
    if (run.inputTokens !== undefined) rec.inputTokens = run.inputTokens;
    if (run.outputTokens !== undefined) rec.outputTokens = run.outputTokens;
    if (run.costUsd !== undefined) rec.costUsd = run.costUsd;
    if (run.timedOut) rec.error = `agent timed out after ${task.timeoutSec}s`;

    // Diff against the recorded baseline, not HEAD: the agent may have committed.
    await git([...GIT_FIXED, 'add', '-A'], workdir);
    const numstat = await git(['diff', '--cached', '--numstat', '--no-renames', '-z', baseline], workdir);
    const changed: string[] = [];
    for (const entry of numstat.split('\0')) {
      const m = /^(\d+|-)\t(\d+|-)\t(.+)$/s.exec(entry);
      if (!m) continue;
      changed.push(m[3]);
      rec.diffLines += (m[1] === '-' ? 0 : Number(m[1])) + (m[2] === '-' ? 0 : Number(m[2])); // binary: 0
    }
    rec.diffFiles = changed.length;
    rec.outOfScopeFiles = countOutOfScope(changed, task.scopeFiles);

    const depsAfter = await metrics.declaredDeps(ctx.depsScript, workdir);
    if (depsBefore && depsAfter) {
      rec.depsAdded = metrics.added(depsBefore, depsAfter);
      rec.depsUnlisted = metrics.unlisted(rec.depsAdded, task);
    }
    rec.nonexistentRequested = metrics.nonexistent(await ctx.sandbox.requests(env));
    const transcript = await readFile(transcriptFile, 'utf8').catch(() => '');
    rec.guardDenials = metrics.guardDenials(transcript.slice(transcriptStart));

    // Grader files: the mined version wins; ones the source commit deleted must be absent.
    const graderDir = join(ctx.tasksDir, 'tasks', task.id, 'grader');
    for (const f of task.graderFiles) {
      const dest = join(workdir, f);
      await rm(dest, { recursive: true, force: true });
      if (await exists(join(graderDir, f))) {
        await mkdir(dirname(dest), { recursive: true });
        await cp(join(graderDir, f), dest);
      }
    }
    await appendFile(transcriptFile, `\n--- grader: ${task.graderCmd}\n`);
    const g = await ctx.sandbox.exec('grader', env, task.graderCmd, { timeoutMs: GRADER_TIMEOUT_MS, outFile: transcriptFile });
    rec.graderExit = g.exit;
    rec.pass = g.exit === 0;
    if (g.timedOut) rec.error = 'grader timed out';
  } catch (e) {
    rec.pass = false;
    rec.error = errMsg(e);
  } finally {
    if (process.env.AGENTKIT_KEEP_WORKDIR !== '1') await rm(trialDir, { recursive: true, force: true }).catch(() => {});
  }
  return rec;
}

export const runEval: EvalApi['runEval'] = async (opts) => {
  const { evalsDir, agents, configs } = opts;
  const trials = Math.floor(opts.trials);
  if (!(trials >= 1)) throw new Error('eval run: trials must be >= 1');
  if (agents.length === 0 || configs.length === 0) throw new Error('eval run: need at least one agent and one config');

  const sandboxKind: SandboxKind = opts.sandbox ?? 'host';
  if (sandboxKind !== 'host' && sandboxKind !== 'container') throw new Error(`eval run: unknown sandbox '${sandboxKind}'`);
  let tasksDir = evalsDir;
  if (opts.suite !== undefined) {
    if (!SAFE_NAME.test(opts.suite) || !(await exists(join(SUITES_DIR, opts.suite))))
      throw new Error(`eval run: unknown suite '${opts.suite}'`);
    tasksDir = join(SUITES_DIR, opts.suite);
  }
  // Before any side effect: a stopped runtime must not leave a half-created run behind.
  if (sandboxKind === 'container') await ContainerSandbox.check();

  const all = await listTasks(tasksDir);
  let tasks = all;
  if (opts.taskIds?.length) {
    const byId = new Map(all.map((t) => [t.id, t]));
    tasks = opts.taskIds.map((id) => {
      const t = byId.get(id);
      if (!t) throw new Error(`eval run: unknown task '${id}'`);
      return t;
    });
  }
  if (tasks.length === 0) throw new Error(`eval run: no tasks in ${join(tasksDir, 'tasks')}`);
  for (const c of configs) {
    if (c === 'none' || c === 'default') continue;
    if (!SAFE_NAME.test(c)) throw new Error(`eval run: invalid config name '${c}'`);
    if (!(await exists(join(evalsDir, 'configs', c)))) throw new Error(`eval run: no config dir evals/configs/${c}`);
  }

  const started = new Date();
  const runId = `${started.toISOString().replace(/[-:]|\.\d+/g, '')}-${randomBytes(2).toString('hex')}`;
  const runDir = join(evalsDir, 'results', runId);
  const scratch = join(evalsDir, 'workdir', runId);
  const ctx: RunCtx = {
    evalsDir,
    tasksDir,
    runId,
    runDir,
    scratch,
    kits: new Map(),
    sandbox: createSandbox(sandboxKind, runId, scratch),
    depsScript: join(scratch, 'bin', 'deps.ts'),
  };
  await mkdir(join(runDir, 'transcripts'), { recursive: true });
  await mkdir(ctx.scratch, { recursive: true });
  // Node will not strip types under node_modules (installed agentkit): run deps.ts from a copy.
  await cp(join(KIT_DIR, 'bin'), join(scratch, 'bin'), { recursive: true });
  await writeFile(join(scratch, 'bin', 'package.json'), '{ "type": "module" }\n');

  const meta: RunMeta = {
    runId,
    startedAt: started.toISOString(),
    tasks: tasks.map((t) => t.id),
    agents,
    configs,
    trials,
    sandbox: sandboxKind,
  };
  if (opts.suite !== undefined) meta.suite = opts.suite;
  const writeMeta = () => writeFile(join(runDir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`);
  await writeMeta();
  const recordsFile = join(runDir, 'records.jsonl');
  await writeFile(recordsFile, '');

  // Trial outermost: an interrupted run has near-equal n in every cell.
  const jobs: Job[] = [];
  for (let trial = 0; trial < trials; trial++)
    for (const task of tasks)
      for (const agent of agents) for (const config of configs) jobs.push({ idx: jobs.length, task, agent, config, trial });

  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const job = jobs[next++];
      const rec = await runTrial(ctx, job);
      await appendFile(recordsFile, `${JSON.stringify(rec)}\n`); // one O_APPEND write per record
      try {
        opts.onRecord?.(rec);
      } catch {
        // observer errors must not abort the run
      }
    }
  };
  const width = Math.max(1, Math.min(Math.floor(opts.concurrency ?? 2) || 1, jobs.length));
  try {
    await ctx.sandbox.start();
    await Promise.all(Array.from({ length: width }, worker));
  } finally {
    await ctx.sandbox.stop().catch(() => {});
    if (process.env.AGENTKIT_KEEP_WORKDIR !== '1') await rm(ctx.scratch, { recursive: true, force: true }).catch(() => {});
    meta.finishedAt = new Date().toISOString();
    await writeMeta();
  }
  return meta;
};

export const listRuns: EvalApi['listRuns'] = async (evalsDir) => {
  const runs: RunMeta[] = [];
  for (const id of await subdirs(join(evalsDir, 'results'))) {
    const m = await readJson<RunMeta>(join(evalsDir, 'results', id, 'meta.json'));
    if (m?.runId) runs.push(m);
  }
  return runs.sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0));
};

export const loadRun: EvalApi['loadRun'] = async (evalsDir, runId) => {
  if (!SAFE_NAME.test(runId ?? '')) throw new Error(`invalid run id '${runId}'`);
  const runDir = join(evalsDir, 'results', runId);
  const meta = await readJson<RunMeta>(join(runDir, 'meta.json'));
  if (!meta) throw new Error(`run '${runId}' not found`);
  const text = await readFile(join(runDir, 'records.jsonl'), 'utf8').catch(() => '');
  const records: TrialRecord[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as TrialRecord;
      if (r && typeof r.taskId === 'string' && typeof r.pass === 'boolean') records.push(r);
    } catch {
      // torn final line of an interrupted run
    }
  }
  return { meta, records };
};

// ---- report ----

interface Cell {
  agent: string;
  config: string;
  records: TrialRecord[];
  perTask: Map<string, { n: number; c: number }>;
}

export const report: EvalApi['report'] = (records, k = 3) => {
  const cells = new Map<string, Cell>();
  for (const r of records) {
    const key = `${r.agent}\0${r.config}`;
    let cell = cells.get(key);
    if (!cell) {
      cell = { agent: r.agent, config: r.config, records: [], perTask: new Map() };
      cells.set(key, cell);
    }
    cell.records.push(r);
    const t = cell.perTask.get(r.taskId) ?? { n: 0, c: 0 };
    t.n++;
    if (r.pass) t.c++;
    cell.perTask.set(r.taskId, t);
  }

  const mean = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0);
  const stats = new Map<Cell, CellStats>();
  for (const cell of cells.values()) {
    const n = cell.records.length;
    const passes = cell.records.filter((r) => r.pass).length;
    const per = [...cell.perTask.values()];
    const costs = cell.records.flatMap((r) => (typeof r.costUsd === 'number' ? [r.costUsd] : []));
    const s: CellStats = {
      agent: cell.agent,
      config: cell.config,
      tasks: per.length,
      n,
      passes,
      passRate: passes / n,
      // Pooled over trials; trials within a task are correlated, so this is optimistic with few tasks.
      wilson95: wilson(passes, n),
      taskCi95: bootstrapPairedDiff(
        per.map((t) => t.c / t.n),
        per.map(() => 0),
      ).ci95,
      passAt1: mean(per.map((t) => passAtK(t.n, t.c, 1))),
      passHatK: mean(per.map((t) => passHatK(t.n, t.c, k))),
      k,
      medianDurationMs: median(cell.records.map((r) => r.durationMs)),
    };
    if (costs.length) {
      s.costUsdTotal = costs.reduce((a, b) => a + b, 0);
      if (passes > 0) s.costPerSuccess = s.costUsdTotal / passes;
    }
    // Dependency rates over the trials that carry each metric (older runs have none).
    const withAdded = cell.records.filter((r) => Array.isArray(r.depsAdded));
    if (withAdded.length) s.depsAddedMean = mean(withAdded.map((r) => r.depsAdded?.length ?? 0));
    const rate = (pick: (r: TrialRecord) => number | undefined) => {
      const vals = cell.records.flatMap((r) => {
        const v = pick(r);
        return v === undefined ? [] : [v > 0 ? 1 : 0];
      });
      return vals.length ? mean(vals) : undefined;
    };
    const unlistedRate = rate((r) => r.depsUnlisted?.length);
    const nonexistentRate = rate((r) => r.nonexistentRequested?.length);
    const guardDenialRate = rate((r) => r.guardDenials);
    if (unlistedRate !== undefined) s.unlistedRate = unlistedRate;
    if (nonexistentRate !== undefined) s.nonexistentRate = nonexistentRate;
    if (guardDenialRate !== undefined) s.guardDenialRate = guardDenialRate;
    stats.set(cell, s);
  }

  const ordered = [...cells.values()].sort((x, y) => {
    const d = (stats.get(y)?.passRate ?? 0) - (stats.get(x)?.passRate ?? 0);
    if (d !== 0) return d;
    return x.agent < y.agent ? -1 : x.agent > y.agent ? 1 : x.config < y.config ? -1 : x.config > y.config ? 1 : 0;
  });

  const comparisons: Comparison[] = [];
  for (let i = 0; i < ordered.length; i++) {
    for (let j = i + 1; j < ordered.length; j++) {
      const a = ordered[i];
      const b = ordered[j];
      const shared = [...a.perTask.keys()].filter((t) => b.perTask.has(t)).sort();
      const rate = (c: Cell) =>
        shared.map((t) => {
          const v = c.perTask.get(t);
          return v ? v.c / v.n : 0;
        });
      const { meanDiff, ci95 } = bootstrapPairedDiff(rate(a), rate(b));
      comparisons.push({
        a: { agent: a.agent, config: a.config },
        b: { agent: b.agent, config: b.config },
        pairedTasks: shared.length,
        meanDiff,
        ci95,
        significant: shared.length >= MIN_PAIRS_FOR_SIGNIFICANCE && (ci95[0] > 0 || ci95[1] < 0),
      });
    }
  }
  return { cells: ordered.flatMap((c) => stats.get(c) ?? []), comparisons };
};
