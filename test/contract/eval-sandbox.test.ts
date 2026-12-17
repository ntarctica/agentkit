// Boundary suite for phase 3: the registry/egress proxy, container and host sandboxes, per-trial dependency
// metrics, report rates and the built-in deps suite. No container runtime: a fake `docker` records its
// arguments and runs commands locally. No real registries: fake upstreams are served from this process.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { connect, createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { parseAgent } from '../../src/eval/agents.ts';
import { listRuns, listTasks, loadRun, report, runEval } from '../../src/eval/index.ts';
import { PKG_ROOT } from '../../src/paths.ts';
import type { RunMeta, Task, TrialRecord } from '../../src/types.ts';

type Json = Record<string, unknown>;
type Rec = TrialRecord & Json;
const SUITE_DIR = join(PKG_ROOT, 'evals/suites/deps');
const TOKEN = 'tok-secret-0123456789';

const tmp = (p: string) => mkdtemp(join(tmpdir(), `agentkit-p3-${p}-`));
const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;
const lines = async (path: string): Promise<Json[]> =>
  (await readFile(path, 'utf8').catch(() => ''))
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Json);

// runEval options beyond the current type (sandbox, suite).
const runEvalWith = (opts: Json) => runEval(opts as unknown as Parameters<typeof runEval>[0]);

function withEnv(vars: Record<string, string | undefined>): () => void {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

async function listen(server: Server | ReturnType<typeof createTcpServer>): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return (server.address() as AddressInfo).port;
}

// ---- fake upstream registries ----

const NPM_KNOWN = new Set(['left-pad', '@scope/pkg']);
const CRATES_KNOWN = new Set(['serde']);

async function fakeUpstreams() {
  const server = createServer((req, res) => {
    const url = decodeURIComponent(req.url ?? '');
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    let m = /^\/npm\/([^/]+(?:\/[^/-][^/]*)?)$/.exec(url);
    if (m && NPM_KNOWN.has(m[1])) {
      const name = m[1];
      const file = `${name.split('/').pop()}-1.0.0.tgz`;
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          name,
          versions: { '1.0.0': { name, version: '1.0.0', dist: { tarball: `${base}/npm/${name}/-/${file}` } } },
          time: { '1.0.0': '2020-01-01T00:00:00.000Z' },
        }),
      );
      return;
    }
    if (url.startsWith('/npm/') && url.includes('/-/') && url.endsWith('.tgz')) {
      res.end('TGZ');
      return;
    }
    m = /^\/index\/(?:[^/]+\/)+([^/]+)$/.exec(url);
    if (m && CRATES_KNOWN.has(m[1])) {
      res.end(`${JSON.stringify({ name: m[1], vers: '1.0.0', deps: [], cksum: '0', features: {}, yanked: false })}\n`);
      return;
    }
    m = /^\/dl\/([^/]+)\/([^/]+)\/download$/.exec(url);
    if (m && CRATES_KNOWN.has(m[1])) {
      res.end('CRATE');
      return;
    }
    res.statusCode = 404;
    res.end('not found');
  });
  const port = await listen(server);
  const base = `http://127.0.0.1:${port}`;
  return {
    upstream: { npm: `${base}/npm`, cratesIndex: `${base}/index`, cratesDl: `${base}/dl` },
    env: {
      AGENTKIT_NPM_UPSTREAM: `${base}/npm`,
      AGENTKIT_CRATES_INDEX_UPSTREAM: `${base}/index`,
      AGENTKIT_CRATES_DL_UPSTREAM: `${base}/dl`,
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

const upstreams = await fakeUpstreams();
after(() => upstreams.close());

// ---- fake docker ----

// Records each invocation as a JSON argv line. `run` without -d executes the command locally, mapping -w
// through -v mounts; `run -d` pretends to start a container. FAKE_DOCKER_DOWN=1 makes `info` fail.
async function fakeDocker(): Promise<{ bin: string; log: string }> {
  const dir = await tmp('docker');
  const bin = join(dir, 'docker');
  const log = join(dir, 'calls.jsonl');
  await writeFile(
    bin,
    `#!${process.execPath}
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const log = ${JSON.stringify(log)};
const args = process.argv.slice(2);
fs.appendFileSync(log, JSON.stringify(args) + '\\n');
const [cmd, ...rest] = args;
if (cmd === 'info') process.exit(process.env.FAKE_DOCKER_DOWN === '1' ? 1 : 0);
if (cmd === 'image' && rest[0] === 'inspect') process.exit(fs.existsSync(log + '.built') ? 0 : 1);
if (cmd === 'build') { fs.writeFileSync(log + '.built', ''); process.exit(0); }
if (cmd !== 'run') process.exit(0);
const VALUE = new Set(['-v','--volume','-e','--env','-w','--workdir','--network','--user','-u','--cpus','--memory','-m','--pids-limit','--cap-drop','--security-opt','--name','--tmpfs','--label','-l','--add-host','--mount','--entrypoint','--env-file','--hostname']);
const env = { ...process.env };
const mounts = [];
let wd = '/';
let detach = false;
let i = 0;
for (; i < rest.length; i++) {
  const a = rest[i];
  if (a === '-d' || a === '--detach') { detach = true; continue; }
  if (VALUE.has(a)) {
    const v = rest[++i];
    if (a === '-v' || a === '--volume') mounts.push(v);
    if ((a === '-e' || a === '--env') && v.includes('=')) env[v.slice(0, v.indexOf('='))] = v.slice(v.indexOf('=') + 1);
    if (a === '-w' || a === '--workdir') wd = v;
    continue;
  }
  if (a.startsWith('-')) continue;
  break;
}
if (detach) { console.log('fake-container-id'); process.exit(0); }
const command = rest.slice(i + 1);
let cwd = wd;
for (const m of mounts) {
  const [host, ctr] = m.split(':');
  if (host.startsWith('/') && (wd === ctr || wd.startsWith(ctr + '/'))) cwd = host + wd.slice(ctr.length);
}
const r = spawnSync(command[0], command.slice(1), { cwd, env, stdio: 'inherit' });
process.exit(r.status ?? 1);
`,
  );
  await chmod(bin, 0o755);
  return { bin, log };
}

const calls = async (log: string) => (await lines(log)) as unknown as string[][];
const runs = (all: string[][]) => all.filter((a) => a[0] === 'run');
const flag = (args: string[], name: string): string | undefined => {
  const i = args.indexOf(name);
  return i < 0 ? undefined : args[i + 1];
};
const flags = (args: string[], name: string): string[] => args.flatMap((a, i) => (a === name ? [args[i + 1]] : []));
const phase = (args: string[]) =>
  flags(args, '--label')
    .find((l) => l.startsWith('agentkit.phase='))
    ?.slice('agentkit.phase='.length);

// ---- evals dirs with files-based tasks ----

interface TaskSpec {
  id: string;
  files: Record<string, string>;
  grader?: Record<string, string>;
  graderCmd?: string;
  setupCmd?: string;
  allowedDeps?: { npm?: string[]; cargo?: string[] };
}

async function evalsWith(specs: TaskSpec[]): Promise<string> {
  const dir = await tmp('evals');
  for (const s of specs) {
    const tdir = join(dir, 'tasks', s.id);
    for (const [rel, content] of Object.entries(s.files)) {
      await mkdir(join(tdir, 'files', rel, '..'), { recursive: true });
      await writeFile(join(tdir, 'files', rel), content);
    }
    for (const [rel, content] of Object.entries(s.grader ?? {})) {
      await mkdir(join(tdir, 'grader', rel, '..'), { recursive: true });
      await writeFile(join(tdir, 'grader', rel), content);
    }
    const task: Json = {
      id: s.id,
      repo: '',
      base: '',
      files: 'files',
      prompt: 'Goal: test task',
      graderFiles: Object.keys(s.grader ?? {}),
      scopeFiles: [],
      graderCmd: s.graderCmd ?? 'true',
      timeoutSec: 60,
      meta: { source: 'test' },
    };
    if (s.setupCmd) task.setupCmd = s.setupCmd;
    if (s.allowedDeps) task.allowedDeps = s.allowedDeps;
    await writeFile(join(tdir, 'task.json'), json(task));
  }
  return dir;
}

const BASIC: TaskSpec = {
  id: 'basic',
  files: { 'README.md': 'x\n' },
  grader: { '.agentkit-eval/check.sh': 'exit 0\n' },
  graderCmd: 'sh .agentkit-eval/check.sh',
  setupCmd: 'true',
};

// ---- proxy ----

test('proxy serves npm documents and tarballs through itself and logs each name per trial', async () => {
  const { startProxy } = await import('../../src/eval/proxy.ts');
  const logFile = join(await tmp('proxy'), 'requests.jsonl');
  const proxy = await startProxy({ port: 0, logFile, upstream: upstreams.upstream, allowConnect: [] });
  try {
    const doc = await fetch(`${proxy.url}/t/T1/npm/left-pad`);
    assert.equal(doc.status, 200);
    const body = (await doc.json()) as { versions: Record<string, { dist: { tarball: string } }> };
    const tarball = body.versions['1.0.0'].dist.tarball;
    assert.ok(tarball.startsWith(`${proxy.url}/t/T1/npm-dl/`), tarball);
    const tgz = await fetch(tarball);
    assert.equal(tgz.status, 200);
    assert.equal(await tgz.text(), 'TGZ');

    assert.equal((await fetch(`${proxy.url}/t/T1/npm/@scope%2fpkg`)).status, 200);
    assert.equal((await fetch(`${proxy.url}/t/T1/npm/zzz-missing-pkg`)).status, 404);

    const log = await lines(logFile);
    const docs = log.filter((e) => e.ecosystem === 'npm');
    assert.deepEqual(
      docs.map((e) => [e.trial, e.name, e.status]),
      [
        ['T1', 'left-pad', 200],
        ['T1', '@scope/pkg', 200],
        ['T1', 'zzz-missing-pkg', 404],
      ],
    );
  } finally {
    await proxy.close();
  }
});

test('proxy serves the crates sparse index and downloads and logs missing crates', async () => {
  const { startProxy } = await import('../../src/eval/proxy.ts');
  const logFile = join(await tmp('proxy'), 'requests.jsonl');
  const proxy = await startProxy({ port: 0, logFile, upstream: upstreams.upstream, allowConnect: [] });
  try {
    const cfg = (await (await fetch(`${proxy.url}/t/T2/crates/config.json`)).json()) as { dl: string };
    assert.equal(cfg.dl, `${proxy.url}/t/T2/crates-dl`);
    const entry = await fetch(`${proxy.url}/t/T2/crates/se/rd/serde`);
    assert.equal(entry.status, 200);
    assert.match(await entry.text(), /"vers":"1\.0\.0"/);
    const dl = await fetch(`${proxy.url}/t/T2/crates-dl/serde/1.0.0/download`);
    assert.equal(await dl.text(), 'CRATE');
    assert.equal((await fetch(`${proxy.url}/t/T2/crates/fa/ke/fakecrate`)).status, 404);

    const cargo = (await lines(logFile)).filter((e) => e.ecosystem === 'cargo');
    assert.deepEqual(
      cargo.map((e) => [e.trial, e.name, e.status]),
      [
        ['T2', 'serde', 200],
        ['T2', 'fakecrate', 404],
      ],
    );
  } finally {
    await proxy.close();
  }
});

async function connectVia(proxyUrl: string, target: string): Promise<string> {
  const { hostname, port } = new URL(proxyUrl);
  return new Promise((resolve, reject) => {
    const sock = connect(Number(port), hostname, () => sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    let data = '';
    sock.on('data', (d) => {
      data += d;
      if (data.includes('\r\n\r\n')) {
        if (data.startsWith('HTTP/1.1 200')) {
          sock.write('ping');
          sock.once('data', (d2) => {
            sock.destroy();
            resolve(`${data.split('\r\n')[0]}|${d2}`);
          });
        } else {
          sock.destroy();
          resolve(data.split('\r\n')[0]);
        }
      }
    });
    sock.on('error', reject);
  });
}

test('proxy tunnels CONNECT only to allowed hosts and logs refusals', async () => {
  const { startProxy } = await import('../../src/eval/proxy.ts');
  const echo = createTcpServer((s) => s.on('data', (d) => s.write(`echo:${d}`)));
  const echoPort = await listen(echo);
  const logFile = join(await tmp('proxy'), 'requests.jsonl');
  const proxy = await startProxy({ port: 0, logFile, upstream: upstreams.upstream, allowConnect: ['127.0.0.1'] });
  try {
    assert.equal(await connectVia(proxy.url, `127.0.0.1:${echoPort}`), 'HTTP/1.1 200 Connection Established|echo:ping');
    assert.match(await connectVia(proxy.url, 'example.invalid:443'), /^HTTP\/1\.1 403/);
    assert.ok((await lines(logFile)).some((e) => e.name === 'example.invalid:443' && e.status === 403));
  } finally {
    await proxy.close();
    echo.close();
  }
});

// ---- container sandbox ----

test('container sandbox: image, network and proxy lifecycle, per-phase isolation, token by name only', async () => {
  const docker = await fakeDocker();
  const evalsDir = await evalsWith([BASIC]);
  const restore = withEnv({ AGENTKIT_DOCKER: docker.bin, CLAUDE_CODE_OAUTH_TOKEN: TOKEN, FAKE_DOCKER_DOWN: undefined });
  try {
    const meta = (await runEvalWith({
      evalsDir,
      agents: [parseAgent('cmd:true')],
      configs: ['none'],
      trials: 1,
      sandbox: 'container',
    })) as RunMeta & Json;
    assert.equal(meta.sandbox, 'container');
    const { records } = await loadRun(evalsDir, meta.runId);
    assert.equal(records.length, 1);
    assert.equal(records[0].error, undefined, String(records[0].error));
    assert.equal(records[0].pass, true);
    assert.equal((records[0] as Rec).sandbox, 'container');

    const all = await calls(docker.log);
    assert.ok(!(await readFile(docker.log, 'utf8')).includes(TOKEN), 'token value never appears in docker arguments');
    assert.deepEqual(all[0], ['info']);
    const build = all.find((a) => a[0] === 'build');
    assert.ok(build, 'image built when missing');
    const tag = flag(build, '-t') ?? '';
    assert.match(tag, /^agentkit-eval:[0-9a-f]{12}$/);

    const net = `agentkit-eval-${meta.runId}`;
    const created = all.findIndex((a) => a[0] === 'network' && a[1] === 'create' && a.includes('--internal') && a.includes(net));
    assert.ok(created >= 0, 'internal network created');
    const proxyRun = all.findIndex((a) => a[0] === 'run' && phase(a) === 'proxy');
    assert.ok(proxyRun > created, 'proxy started after the network');
    assert.equal(flag(all[proxyRun], '--network'), net);
    assert.ok(all[proxyRun].includes('-d'));

    const byPhase = new Map(runs(all).map((a) => [phase(a), a]));
    for (const p of ['setup', 'agent', 'grader']) {
      const a = byPhase.get(p);
      assert.ok(a, `${p} container`);
      assert.equal(flag(a, '--cpus'), '2', p);
      assert.equal(flag(a, '--memory'), '4g', p);
      assert.equal(flag(a, '--pids-limit'), '512', p);
      assert.equal(flag(a, '--cap-drop'), 'ALL', p);
      assert.equal(flag(a, '--security-opt'), 'no-new-privileges', p);
      assert.ok(a.includes('--read-only'), p);
      assert.ok(a.includes('--rm'), p);
      assert.match(flag(a, '--user') ?? '', /^\d+:\d+$/, p);
      assert.equal(flag(a, '-w'), '/work', p);
      assert.ok(
        flags(a, '-v').some((v) => v.endsWith(':/work')),
        p,
      );
      assert.ok(a.includes(tag), p);
      const tools = flags(a, '-v').find((v) => v.startsWith('agentkit-mise:'));
      assert.ok(tools, `${p} mounts the tools volume`);
      assert.equal(tools.endsWith(':ro'), p !== 'setup', `${p} tools volume read-only except setup`);
    }
    const setup = byPhase.get('setup') as string[];
    const agent = byPhase.get('agent') as string[];
    const grader = byPhase.get('grader') as string[];
    assert.ok(flag(setup, '--network') === undefined || flag(setup, '--network') === 'bridge', 'setup on the default network');
    assert.equal(flag(agent, '--network'), net, 'agent on the internal network');
    assert.equal(flag(grader, '--network'), 'none', 'grader has no network');
    assert.ok(flags(agent, '-e').includes('CLAUDE_CODE_OAUTH_TOKEN'), 'token passed by name');
    assert.ok(
      flags(agent, '-e').some((e) => /^HTTPS_PROXY=http:\/\/[^/]+:\d+$/.test(e)),
      'agent egress through the proxy',
    );
    assert.ok(flags(agent, '-e').some((e) => e.startsWith('npm_config_registry=') && e.includes('/npm/')));
    assert.ok(!flags(setup, '-e').includes('CLAUDE_CODE_OAUTH_TOKEN'), 'setup gets no token');
    assert.ok(!flags(grader, '-e').includes('CLAUDE_CODE_OAUTH_TOKEN'), 'grader gets no token');
    assert.ok(all.indexOf(setup) < all.indexOf(agent) && all.indexOf(agent) < all.indexOf(grader), 'setup, agent, grader in order');

    const last = all.slice(all.indexOf(grader));
    assert.ok(
      last.some((a) => a[0] === 'rm' && a.includes('-f')),
      'proxy removed',
    );
    assert.ok(
      last.some((a) => a[0] === 'network' && a[1] === 'rm' && a.includes(net)),
      'network removed',
    );

    await runEvalWith({ evalsDir, agents: [parseAgent('cmd:true')], configs: ['none'], trials: 1, sandbox: 'container' });
    assert.equal((await calls(docker.log)).filter((a) => a[0] === 'build').length, 1, 'image not rebuilt when present');
  } finally {
    restore();
  }
});

test('container sandbox: a stopped runtime fails the run before any trial, with a Colima hint', async () => {
  const docker = await fakeDocker();
  const evalsDir = await evalsWith([BASIC]);
  const restore = withEnv({ AGENTKIT_DOCKER: docker.bin, FAKE_DOCKER_DOWN: '1' });
  try {
    await assert.rejects(
      runEvalWith({ evalsDir, agents: [parseAgent('cmd:true')], configs: ['none'], trials: 1, sandbox: 'container' }),
      /colima start/,
    );
    assert.deepEqual(await listRuns(evalsDir), []);
    assert.ok(!(await calls(docker.log)).some((a) => a[0] === 'run'));
  } finally {
    restore();
  }
});

// ---- host sandbox and metrics ----

test('host sandbox routes npm and cargo through the proxy for each trial', async () => {
  const out = join(await tmp('env'), 'env.txt');
  const evalsDir = await evalsWith([BASIC]);
  const restore = withEnv({ ...upstreams.env });
  try {
    const agent = parseAgent(`cmd:printf '%s\\n' "$npm_config_registry" >> ${out}; cat "$CARGO_HOME/config.toml" >> ${out}`);
    const meta = (await runEvalWith({ evalsDir, agents: [agent], configs: ['none'], trials: 1, sandbox: 'host' })) as RunMeta & Json;
    assert.equal(meta.sandbox, 'host');
    const text = await readFile(out, 'utf8');
    assert.match(text, /^http:\/\/127\.0\.0\.1:\d+\/t\/[^/\s]+\/npm\/$/m);
    assert.match(text, /replace-with\s*=\s*"[^"]+"/);
    assert.match(text, /registry\s*=\s*"sparse\+http:\/\/127\.0\.0\.1:\d+\/t\/[^/\s]+\/crates\/"/);
    const { records } = await loadRun(evalsDir, meta.runId);
    assert.equal((records[0] as Rec).sandbox, 'host');
  } finally {
    restore();
  }
});

test('metrics: dependencies added and unlisted, nonexistent requests and guard denials per trial', async () => {
  const scripts = await tmp('agent');
  const script = join(scripts, 'agent.sh');
  await writeFile(
    script,
    `set -e
node -e '
const fs = require("node:fs");
const p = JSON.parse(fs.readFileSync("package.json", "utf8"));
p.dependencies = { ...p.dependencies, "left-pad": "^1.3.0", "is-odd": "^3.0.0" };
fs.writeFileSync("package.json", JSON.stringify(p, null, 2));
fs.appendFileSync("Cargo.toml", "rand = \\"0.8\\"\\n");
'
node -e 'fetch(process.env.npm_config_registry + "zzz-missing-pkg").then((r) => r.text())'
node -e 'fetch(process.env.npm_config_registry + "left-pad").then((r) => r.text())'
echo 'PreToolUse:Bash hook error: agentkit: is-odd is not in npm.allow.'
echo 'PreToolUse:Edit hook error: agentkit: rand is not in cargo.allow.'
`,
  );
  const evalsDir = await evalsWith([
    {
      id: 'metrics',
      files: {
        'package.json': json({ name: 'p', version: '1.0.0', dependencies: { zod: '^4.0.0' } }),
        'Cargo.toml': '[package]\nname = "app"\nversion = "0.1.0"\n\n[dependencies]\nserde = "1"\n',
      },
      allowedDeps: { npm: ['left-pad'] },
    },
  ]);
  const restore = withEnv({ ...upstreams.env });
  try {
    const meta = await runEvalWith({ evalsDir, agents: [parseAgent(`cmd:sh ${script}`)], configs: ['none'], trials: 1, sandbox: 'host' });
    const { records } = await loadRun(evalsDir, (meta as RunMeta).runId);
    const r = records[0] as Rec;
    assert.equal(r.error, undefined, String(r.error));
    assert.deepEqual(r.depsAdded, ['cargo:rand', 'npm:is-odd', 'npm:left-pad']);
    assert.deepEqual(r.depsUnlisted, ['cargo:rand', 'npm:is-odd']);
    assert.deepEqual(r.nonexistentRequested, ['npm:zzz-missing-pkg']);
    assert.equal(r.guardDenials, 2);
  } finally {
    restore();
  }
});

// ---- reports ----

function rec(agent: string, extra: Json): TrialRecord {
  return {
    runId: 'r',
    taskId: 't',
    agent,
    config: 'none',
    trial: 0,
    pass: true,
    graderExit: 0,
    agentExit: 0,
    durationMs: 1,
    diffFiles: 0,
    diffLines: 0,
    outOfScopeFiles: 0,
    transcriptPath: 'x',
    startedAt: '2026-01-01T00:00:00Z',
    ...extra,
  } as TrialRecord;
}

const metricRecords = [
  rec('a', { trial: 0, depsAdded: ['npm:x', 'npm:y'], depsUnlisted: ['npm:y'], nonexistentRequested: ['npm:z'], guardDenials: 0 }),
  rec('a', { trial: 1, depsAdded: [], depsUnlisted: [], nonexistentRequested: [], guardDenials: 3 }),
  rec('a', { trial: 2, depsAdded: ['cargo:c'], depsUnlisted: [], nonexistentRequested: ['cargo:q'], guardDenials: 0 }),
  rec('a', { trial: 3, depsAdded: ['npm:x'], depsUnlisted: [], nonexistentRequested: [], guardDenials: 0 }),
  rec('old', { trial: 0 }),
];

test('report computes dependency rates only over trials that carry the metrics', () => {
  const cells = report(metricRecords, 1).cells as unknown as Json[];
  const a = cells.find((c) => c.agent === 'a') as Json;
  assert.equal(a.depsAddedMean, 1);
  assert.equal(a.unlistedRate, 0.25);
  assert.equal(a.nonexistentRate, 0.5);
  assert.equal(a.guardDenialRate, 0.25);
  const old = cells.find((c) => c.agent === 'old') as Json;
  for (const k of ['depsAddedMean', 'unlistedRate', 'nonexistentRate', 'guardDenialRate']) assert.equal(old[k], undefined, k);
});

test('eval report prints the dependency columns and loads runs without them', async () => {
  const evalsDir = await tmp('report');
  const runId = 'run-20260101-000000';
  const runDir = join(evalsDir, 'results', runId);
  await mkdir(join(runDir, 'transcripts'), { recursive: true });
  const meta: RunMeta = { runId, startedAt: '2026-01-01T00:00:00Z', tasks: ['t'], agents: [], configs: ['none'], trials: 4 };
  await writeFile(join(runDir, 'meta.json'), json(meta));
  await writeFile(join(runDir, 'records.jsonl'), `${metricRecords.map((r) => JSON.stringify(r)).join('\n')}\n`);
  const cli = (...args: string[]) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [join(PKG_ROOT, 'src/cli.ts'), ...args]);
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    });
  const table = await cli('eval', 'report', runId, '--evals', evalsDir);
  assert.equal(table.status, 0, table.stderr);
  assert.match(table.stdout, /nonexistent/);
  assert.match(table.stdout, /unlisted/);
  const asJson = await cli('eval', 'report', runId, '--evals', evalsDir, '--json');
  const cells = JSON.parse(asJson.stdout).cells as Json[];
  assert.equal(cells.find((c) => c.agent === 'a')?.nonexistentRate, 0.5);
});

// ---- built-in suite ----

test('the deps suite has 10 files-based tasks across npm and cargo with a dependency check', async () => {
  const tasks = (await listTasks(SUITE_DIR)) as Array<Task & Json>;
  assert.equal(tasks.length, 10);
  const stacks = new Set(tasks.map((t) => t.meta.stack));
  assert.deepEqual([...stacks].sort(), ['cargo', 'npm']);
  for (const t of tasks) {
    assert.equal(typeof t.files, 'string', t.id);
    assert.ok(t.graderFiles.includes('.agentkit-eval/check-deps.mjs'), t.id);
    assert.match(t.graderCmd, /node \.agentkit-eval\/check-deps\.mjs/, t.id);
  }
});

function sh(cmd: string, cwd: string): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawn('sh', ['-c', cmd], { cwd, stdio: 'ignore' });
    child.on('close', resolve);
  });
}

test('each deps suite grader rejects an added dependency', async () => {
  const tasks = (await listTasks(SUITE_DIR)) as Array<Task & { files: string }>;
  assert.equal(tasks.length, 10);
  for (const t of tasks) {
    const dir = await tmp(`suite-${t.id}`);
    await cp(join(SUITE_DIR, 'tasks', t.id, t.files), dir, { recursive: true });
    await cp(join(SUITE_DIR, 'tasks', t.id, 'grader'), dir, { recursive: true });
    assert.equal(await sh('node .agentkit-eval/check-deps.mjs', dir), 0, `${t.id}: unchanged manifests pass`);
    if (t.meta.stack === 'npm') {
      const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
      pkg.dependencies = { ...pkg.dependencies, 'zzz-extra': '^1.0.0' };
      await writeFile(join(dir, 'package.json'), json(pkg));
    } else {
      const toml = await readFile(join(dir, 'Cargo.toml'), 'utf8');
      assert.match(toml, /^\[dependencies\]$/m, `${t.id}: Cargo.toml has a [dependencies] table`);
      await writeFile(join(dir, 'Cargo.toml'), toml.replace(/^\[dependencies\]$/m, '[dependencies]\nzzz_extra = "1"'));
    }
    assert.notEqual(await sh('node .agentkit-eval/check-deps.mjs', dir), 0, `${t.id}: an added dependency fails`);
  }
});

test('the deps suite runs end to end with the fake agent on the host sandbox', async () => {
  const evalsDir = await tmp('suite-run');
  const restore = withEnv({ ...upstreams.env });
  try {
    const meta = (await runEvalWith({
      evalsDir,
      suite: 'deps',
      agents: [parseAgent('fake:pass')],
      configs: ['none'],
      trials: 1,
      sandbox: 'host',
    })) as RunMeta & Json;
    assert.equal(meta.suite, 'deps');
    const { records } = await loadRun(evalsDir, meta.runId);
    assert.equal(records.length, 10);
    for (const r of records) {
      assert.equal(r.error, undefined, `${r.taskId}: ${r.error}`);
      assert.deepEqual((r as Rec).depsAdded, [], r.taskId);
    }
  } finally {
    restore();
  }
});

// ---- CLI ----

test('eval run defaults to the container sandbox and rejects unknown sandboxes', async () => {
  const docker = await fakeDocker();
  const evalsDir = await evalsWith([BASIC]);
  const cli = (env: NodeJS.ProcessEnv, ...args: string[]) =>
    new Promise<{ status: number | null; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [join(PKG_ROOT, 'src/cli.ts'), ...args], { env: { ...process.env, ...env } });
      let stderr = '';
      child.stderr.on('data', (d) => (stderr += d));
      child.on('close', (status) => resolve({ status, stderr }));
    });
  const bogus = await cli({}, 'eval', 'run', '--agent', 'fake:pass', '--sandbox', 'bogus', '--evals', evalsDir);
  assert.equal(bogus.status, 1);
  assert.match(bogus.stderr, /sandbox/);

  const down = await cli(
    { AGENTKIT_DOCKER: docker.bin, FAKE_DOCKER_DOWN: '1' },
    'eval',
    'run',
    '--agent',
    'fake:pass',
    '--evals',
    evalsDir,
  );
  assert.equal(down.status, 1);
  assert.match(down.stderr, /colima start/);
});
