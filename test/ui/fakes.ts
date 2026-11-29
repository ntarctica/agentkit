import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { AgentSpec, CoreApi, EvalApi, ProjectStatus, RunMeta, SyncOptions, SyncResult, Task, TrialRecord } from '../../src/types.ts';

export const RUN_ID = 'run-20261128-140200';

const verbs: ProjectStatus['verbs'] = {
  fmt: 'implemented',
  check: 'implemented',
  test: 'implemented',
  audit: 'implemented',
  contract: 'stub',
  build: 'implemented',
  run: 'missing',
};

export function project(root: string, name: string, over: Partial<ProjectStatus> = {}): ProjectStatus {
  return {
    name,
    path: join(root, name),
    managed: true,
    kitVersion: '0.1.0',
    kitSha: 'a1b2c3d4e5f60718',
    current: true,
    drift: [],
    verbs,
    ...over,
  };
}

export const task: Task = {
  id: 'fix-null-deref',
  repo: '/srv/repos/alpha',
  base: 'deadbeef',
  prompt: 'Fix the null dereference in parse().\n\nDetails follow.',
  graderFiles: ['test/parse.test.ts'],
  scopeFiles: ['src/parse.ts', 'test/parse.test.ts'],
  graderCmd: 'node --test test/parse.test.ts',
  timeoutSec: 600,
  meta: { source: 'alpha@deadbeef' },
};

export function record(over: Partial<TrialRecord> = {}): TrialRecord {
  return {
    runId: RUN_ID,
    taskId: task.id,
    agent: 'fake:pass',
    config: 'default',
    trial: 0,
    pass: true,
    graderExit: 0,
    agentExit: 0,
    durationMs: 1200,
    diffFiles: 1,
    diffLines: 8,
    outOfScopeFiles: 0,
    transcriptPath: 'transcripts/fix-null-deref.fake-pass.default.0.jsonl',
    startedAt: '2026-11-28T14:02:00.000Z',
    ...over,
  };
}

export const meta: RunMeta = {
  runId: RUN_ID,
  startedAt: '2026-11-28T14:02:00.000Z',
  finishedAt: '2026-11-28T14:05:00.000Z',
  tasks: [task.id],
  agents: [{ id: 'fake:pass', adapter: 'fake', model: 'pass' }],
  configs: ['default'],
  trials: 2,
};

export interface Fakes {
  core: CoreApi;
  evals: EvalApi;
  calls: { fn: string; args: unknown[] }[];
  // Resolves or rejects the runEval promise currently in flight.
  finishRun: (m?: RunMeta) => void;
  failRun: (e: Error) => void;
  emitRecord: (r: TrialRecord) => void;
}

export function makeFakes(root: string): Fakes {
  const calls: Fakes['calls'] = [];
  const syncResult: SyncResult = { written: ['AGENTS.md'], removed: [], unchanged: ['CLAUDE.md'], conflicts: [] };
  const projects = [
    project(root, 'alpha'),
    project(root, 'beta', { current: false, drift: [{ path: 'AGENTS.md', kind: 'modified' }] }),
    project(root, 'gamma', { managed: false, current: false, kitVersion: undefined, kitSha: undefined }),
  ];
  let settle: { resolve: (m: RunMeta) => void; reject: (e: Error) => void } | null = null;
  let onRecord: ((r: TrialRecord) => void) | undefined;
  const log =
    <A extends unknown[], R>(fn: string, impl: (...args: A) => R) =>
    (...args: A): R => {
      calls.push({ fn, args });
      return impl(...args);
    };

  const core: CoreApi = {
    init: log('init', async (_dir: string, _opts?: SyncOptions) => syncResult),
    sync: log('sync', async (_dir: string, _opts?: SyncOptions) => syncResult),
    verify: log('verify', async () => []),
    status: log('status', async (dir: string) => {
      const p = projects.find((x) => x.name === basename(dir));
      if (!p) throw new Error(`no such project: ${dir}`);
      return p;
    }),
    discoverProjects: log('discoverProjects', async () => projects),
  };

  const evals: EvalApi = {
    listTasks: log('listTasks', async () => [task]),
    mineTask: log('mineTask', async () => task),
    runEval: log('runEval', (opts: Parameters<EvalApi['runEval']>[0]) => {
      onRecord = opts.onRecord;
      return new Promise<RunMeta>((resolve, reject) => {
        settle = { resolve, reject };
      });
    }),
    listRuns: log('listRuns', async () => [meta]),
    loadRun: log('loadRun', async (_evalsDir: string, runId: string) => {
      if (runId !== RUN_ID) throw Object.assign(new Error(`ENOENT: no such run ${runId}`), { code: 'ENOENT' });
      return { meta, records: [record({ trial: 0 }), record({ trial: 1, pass: false, graderExit: 1 })] };
    }),
    report: log('report', (records: TrialRecord[], k = 3) => {
      const passes = records.filter((r) => r.pass).length;
      const rate = records.length ? passes / records.length : 0;
      return {
        cells: [
          {
            agent: 'fake:pass',
            config: 'default',
            tasks: 1,
            n: records.length,
            passes,
            passRate: rate,
            wilson95: [0.09, 0.91] as [number, number],
            taskCi95: [0.05, 0.95] as [number, number],
            passAt1: rate,
            passHatK: 0,
            k,
            medianDurationMs: 1200,
          },
        ],
        comparisons: [],
      };
    }),
  };

  return {
    core,
    evals,
    calls,
    finishRun: (m = meta) => settle?.resolve(m),
    failRun: (e) => settle?.reject(e),
    emitRecord: (r) => onRecord?.(r),
  };
}

export const parseAgent = (spec: string): AgentSpec => {
  const i = spec.indexOf(':');
  const adapter = spec.slice(0, i);
  if (i < 1 || !['claude', 'codex', 'cmd', 'fake'].includes(adapter)) throw new Error(`bad agent spec: ${spec}`);
  return { id: spec, adapter: adapter as AgentSpec['adapter'], model: spec.slice(i + 1) };
};

export interface Fixture {
  root: string;
  evalsDir: string;
  uiDir: string;
}

// Real directories: the handler checks project and transcript paths against the filesystem.
export async function makeFixture(): Promise<Fixture> {
  const base = await mkdtemp(join(tmpdir(), 'agentkit-ui-'));
  const root = join(base, 'src');
  const evalsDir = join(base, 'evals');
  const uiDir = join(base, 'ui');
  for (const p of ['alpha', 'beta', 'gamma']) await mkdir(join(root, p), { recursive: true });
  await mkdir(join(evalsDir, 'results', RUN_ID, 'transcripts'), { recursive: true });
  await mkdir(join(evalsDir, 'results', 'other-run'), { recursive: true });
  await mkdir(uiDir, { recursive: true });
  await writeFile(join(base, 'secret.txt'), 'outside every served directory');
  await writeFile(join(root, 'not-a-dir'), 'file');
  await writeFile(join(evalsDir, 'results', 'other-run', 'records.jsonl'), 'belongs to another run');
  await writeFile(join(evalsDir, 'results', RUN_ID, record().transcriptPath), '{"type":"system"}\n{"type":"result","ok":true}\n');
  await writeFile(join(uiDir, 'index.html'), '<!doctype html><title>agentkit</title>');
  await writeFile(join(uiDir, 'app.js'), 'export {};');
  await writeFile(join(uiDir, 'styles.css'), 'body{}');
  return { root, evalsDir, uiDir };
}

export async function listen(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ server: Server; url: string; port: number }> {
  const server = createServer(handler);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${port}`, port };
}

// fetch() normalizes dot segments before sending; this sends the path byte-for-byte.
export function rawGet(port: number, path: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((done, fail) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => {
        body += c;
      });
      res.on('end', () => done({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', fail);
    req.end();
  });
}

export function post(url: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
}
