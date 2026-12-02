import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import * as core from './core/index.ts';
import { parseAgent } from './eval/agents.ts';
import * as evals from './eval/index.ts';
import { defaultEvalsDir } from './paths.ts';

const USAGE = `agentkit <command>

  init [dir]                 install managed files, create project-owned stubs
  sync [dir] [--force]       re-render managed files from kit
  verify [dir]               exit 1 if managed files drift (CI)
  status [dir]               drift and verb state
  tour [--out <file>] [--proposed]  write one HTML page that explains the project (default .agentkit/tour.html)
  eval mine <repo> <commit> --grader <cmd> [--id x]
  eval run --agent <spec>... [--config default|none|<name>]... [--trials 5] [--task id]...
           [--sandbox container|host] [--suite deps]
  eval report <runId> [--k 3]
  eval runs
  pr create --title "type(scope): subject" --body-file F [--draft]
  pr push                    push follow-up commits to the open PR as the bot
  pr update --body-file F [--pr N]
  pr assets <file>... [--pr N]
  pr status [--pr N]
  github token               print a repo token for the agent's GitHub App
  github setup [--dry-run]   ruleset, merge options, labels, pr-assets branch (uses your gh login)
  pr-policy                  CI check for pull requests
  yolo [<days>d|YYYY-MM-DD|off]  high-risk PRs merge themselves until then, except protected paths
                             (no argument: show state; uses your gh login)

agent spec: claude:<model> | codex:<model> | cmd:<shell template> | fake:pass|fail|flaky`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    force: { type: 'boolean' },
    grader: { type: 'string' },
    id: { type: 'string' },
    agent: { type: 'string', multiple: true },
    config: { type: 'string', multiple: true },
    trials: { type: 'string' },
    task: { type: 'string', multiple: true },
    concurrency: { type: 'string' },
    k: { type: 'string' },
    evals: { type: 'string' },
    json: { type: 'boolean' },
    sandbox: { type: 'string' },
    suite: { type: 'string' },
    title: { type: 'string' },
    'body-file': { type: 'string' },
    draft: { type: 'boolean' },
    pr: { type: 'string' },
    'dry-run': { type: 'boolean' },
    out: { type: 'string' },
    proposed: { type: 'boolean' },
  },
});

const [cmd, ...rest] = positionals;
const evalsDir = resolve(values.evals ?? defaultEvalsDir());
const out = (v: unknown) => console.log(values.json ? JSON.stringify(v, null, 2) : v);

async function main(): Promise<number> {
  switch (cmd) {
    case 'init':
    case 'sync': {
      const r = await core[cmd](resolve(rest[0] ?? '.'), { force: values.force });
      for (const f of r.written) console.log(`write   ${f}`);
      for (const f of r.removed) console.log(`remove  ${f}`);
      for (const c of r.conflicts) console.error(`conflict ${c.path}: locally modified; rerun with --force`);
      return r.conflicts.length ? 1 : 0;
    }
    case 'verify': {
      const d = await core.verify(resolve(rest[0] ?? '.'));
      for (const e of d) console.error(`${e.kind.padEnd(9)} ${e.path}`);
      if (d.length) console.error('agentkit: drift detected; run `agentkit sync`');
      return d.length ? 1 : 0;
    }
    case 'status': {
      const s = await core.status(resolve(rest[0] ?? '.'));
      if (values.json) return (out(s), 0);
      console.log(`${s.name}  managed=${s.managed} current=${s.current} kit=${s.kitVersion ?? '-'}@${s.kitSha?.slice(0, 7) ?? '-'}`);
      for (const e of s.drift) console.log(`  ${e.kind.padEnd(9)} ${e.path}`);
      for (const [v, st] of Object.entries(s.verbs)) console.log(`  verbs/${v.padEnd(9)} ${st}`);
      if (s.lint.length) console.log(`  lint           ${s.lint.join('; ')}`);
      const a = s.architecture;
      if (a) {
        const state = !a.present ? 'none (run /map)' : !a.valid ? 'invalid' : `${a.unmapped} unmapped files, ${a.emptyParts} empty parts`;
        console.log(`  architecture   ${state}${a.proposed ? '; proposal pending' : ''}`);
        const miss = a.missingEvidence;
        if (miss.length) {
          const more = miss.length > 5 ? ` and ${miss.length - 5} more` : '';
          console.log(`  architecture   ${miss.length} missing evidence paths: ${miss.slice(0, 5).join(', ')}${more}`);
        }
      }
      return 0;
    }
    case 'tour': {
      const { tour } = await import('./tour/index.ts');
      return tour(process.cwd(), { out: values.out, proposed: values.proposed });
    }
    case 'eval':
      return evalCmd(rest);
    case 'pr':
    case 'github':
    case 'pr-policy':
    case 'yolo':
      return githubCmd(cmd, rest);
    default:
      console.log(USAGE);
      return cmd ? 1 : 0;
  }
}

async function githubCmd(cmd: string, [sub, ...args]: string[]): Promise<number> {
  const gh = await import('./github/index.ts');
  const dir = process.cwd();
  if (cmd === 'pr-policy') return gh.prPolicy(dir);
  if (cmd === 'yolo') return gh.yolo(dir, sub);
  if (cmd === 'github' && sub === 'token') return gh.token(dir);
  if (cmd === 'github' && sub === 'setup') return gh.githubSetup(dir, { dryRun: values['dry-run'] });
  if (cmd === 'pr' && sub === 'create')
    return gh.prCreate(dir, { title: values.title, bodyFile: values['body-file'], draft: values.draft });
  if (cmd === 'pr' && sub === 'push') return gh.prPush(dir);
  if (cmd === 'pr' && sub === 'update') return gh.prUpdate(dir, { bodyFile: values['body-file'], pr: values.pr });
  if (cmd === 'pr' && sub === 'assets') return gh.prAssets(dir, args, { pr: values.pr });
  if (cmd === 'pr' && sub === 'status') return gh.prStatus(dir, { pr: values.pr });
  console.log(USAGE);
  return 1;
}

async function evalCmd([sub, ...args]: string[]): Promise<number> {
  switch (sub) {
    case 'mine': {
      if (!args[1] || !values.grader) return (console.error('usage: eval mine <repo> <commit> --grader <cmd>'), 1);
      const t = await evals.mineTask({ repo: resolve(args[0]), commit: args[1], evalsDir, graderCmd: values.grader, id: values.id });
      console.log(`task ${t.id}: ${t.graderFiles.length} grader files`);
      return 0;
    }
    case 'run': {
      if (!values.agent?.length) return (console.error('eval run: --agent required'), 1);
      const sandbox = values.sandbox ?? 'container';
      if (sandbox !== 'container' && sandbox !== 'host') return (console.error(`eval run: --sandbox must be container or host`), 1);
      const meta = await evals.runEval({
        evalsDir,
        sandbox,
        suite: values.suite,
        taskIds: values.task,
        agents: values.agent.map(parseAgent),
        configs: values.config ?? ['default'],
        trials: Number(values.trials ?? 5),
        concurrency: Number(values.concurrency ?? 2),
        onRecord: (r) =>
          console.log(`${r.pass ? 'PASS' : 'FAIL'} ${r.taskId} ${r.agent} ${r.config} #${r.trial}${r.error ? ' ' + r.error : ''}`),
      });
      console.log(`run ${meta.runId}`);
      return 0;
    }
    case 'report': {
      const { records } = await evals.loadRun(evalsDir, args[0]);
      const r = evals.report(records, Number(values.k ?? 3));
      if (values.json) return (out(r), 0);
      console.table(
        r.cells.map((c) => ({
          agent: c.agent,
          config: c.config,
          n: c.n,
          pass: c.passRate.toFixed(3),
          wilson95: c.wilson95.map((x) => x.toFixed(3)).join('–'),
          [`pass^${c.k}`]: c.passHatK.toFixed(3),
          '$/success': c.costPerSuccess?.toFixed(2) ?? '-',
          'deps+': c.depsAddedMean?.toFixed(2) ?? '-',
          unlisted: c.unlistedRate?.toFixed(2) ?? '-',
          nonexistent: c.nonexistentRate?.toFixed(2) ?? '-',
          denied: c.guardDenialRate?.toFixed(2) ?? '-',
        })),
      );
      for (const c of r.comparisons)
        console.log(
          `${c.a.agent}/${c.a.config} − ${c.b.agent}/${c.b.config}: ${c.meanDiff.toFixed(3)} [${c.ci95.map((x) => x.toFixed(3)).join(', ')}]${c.significant ? ' *' : ''}`,
        );
      return 0;
    }
    case 'runs': {
      for (const m of await evals.listRuns(evalsDir))
        console.log(`${m.runId}  ${m.tasks.length} tasks × ${m.agents.length} agents × ${m.configs.length} configs × ${m.trials}`);
      return 0;
    }
    default:
      console.log(USAGE);
      return 1;
  }
}

const code = await main().catch((e: Error) => (console.error(`agentkit: ${e.message}`), 1));
if (code >= 0) process.exitCode = code;
