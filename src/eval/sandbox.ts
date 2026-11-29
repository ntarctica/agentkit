// Where eval commands run. `host`: on this machine, package registries routed through a local proxy for
// measurement. `container`: setup, agent and grader each in a fresh container; the agent reaches only the
// model API and the registry proxy, the grader has no network.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { PKG_ROOT } from '../paths.ts';
import type { SandboxKind } from '../types.ts';
import type { ShellResult } from './agents.ts';
import { runShell, shq, subprocessEnv } from './agents.ts';
import type { ProxyLogEntry, RunningProxy } from './proxy.ts';
import { allowFromEnv, startProxy, upstreamFromEnv } from './proxy.ts';

const execFileP = promisify(execFile);

export type Phase = 'setup' | 'agent' | 'grader';

export interface TrialEnv {
  id: string; // path-safe trial slug; proxy log key
  repo: string; // host path of the trial repository
  dir: string; // host path of the trial directory (prompt, npm cache, CARGO_HOME)
}

export interface ExecOpts {
  timeoutMs: number;
  outFile?: string;
}

export interface Sandbox {
  readonly kind: SandboxKind;
  start(): Promise<void>;
  // Writes per-trial registry config (CARGO_HOME/config.toml).
  prepare(trial: TrialEnv): Promise<void>;
  // Setup command for a trial, or null when nothing needs to run.
  setupCommand(trial: TrialEnv, setupCmd: string | undefined): Promise<string | null>;
  exec(phase: Phase, trial: TrialEnv, cmd: string, opts: ExecOpts): Promise<ShellResult>;
  // Paths as the agent command sees them.
  paths(trial: TrialEnv): { workdir: string; promptFile: string };
  requests(trial: TrialEnv): Promise<ProxyLogEntry[]>;
  stop(): Promise<void>;
}

const DOCKERFILE_DIR = join(PKG_ROOT, 'sandbox');

async function readLog(file: string, trial: string): Promise<ProxyLogEntry[]> {
  const text = await readFile(file, 'utf8').catch(() => '');
  const out: ProxyLogEntry[] = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const e = JSON.parse(line) as ProxyLogEntry;
      if (e.trial === trial) out.push(e);
    } catch {
      // torn line
    }
  }
  return out;
}

function cargoConfig(proxyBase: string, trial: string): string {
  return `[source.crates-io]\nreplace-with = "agentkit"\n\n[source.agentkit]\nregistry = "sparse+${proxyBase}/t/${trial}/crates/"\n`;
}

// Environment for agent and grader phases. Paths are as the command sees them.
function trialVars(proxyBase: string, trial: string, dir: string): Record<string, string> {
  return {
    npm_config_registry: `${proxyBase}/t/${trial}/npm/`,
    npm_config_cache: `${dir}/npm-cache`,
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_update_notifier: 'false',
    CARGO_HOME: `${dir}/cargo`,
  };
}

// ---- host ----

export class HostSandbox implements Sandbox {
  readonly kind = 'host' as const;
  private proxy: RunningProxy | null = null;
  private readonly logFile: string;

  constructor(scratch: string) {
    this.logFile = join(scratch, 'proxy-log', 'requests.jsonl');
  }

  async start(): Promise<void> {
    await mkdir(dirname(this.logFile), { recursive: true });
    await writeFile(this.logFile, '');
    this.proxy = await startProxy({ port: 0, logFile: this.logFile, upstream: upstreamFromEnv(), allowConnect: [] });
  }

  private base(): string {
    if (!this.proxy) throw new Error('sandbox not started');
    return this.proxy.url;
  }

  async prepare(trial: TrialEnv): Promise<void> {
    await mkdir(join(trial.dir, 'cargo'), { recursive: true });
    await writeFile(join(trial.dir, 'cargo', 'config.toml'), cargoConfig(this.base(), trial.id));
  }

  async setupCommand(_trial: TrialEnv, setupCmd: string | undefined): Promise<string | null> {
    return setupCmd ?? null;
  }

  exec(phase: Phase, trial: TrialEnv, cmd: string, opts: ExecOpts): Promise<ShellResult> {
    // Setup runs as before; agent and grader see the trial's registry settings.
    const env = phase === 'setup' ? undefined : subprocessEnv(trialVars(this.base(), trial.id, trial.dir));
    return runShell(cmd, { cwd: trial.repo, timeoutMs: opts.timeoutMs, outFile: opts.outFile, env });
  }

  paths(trial: TrialEnv) {
    return { workdir: trial.repo, promptFile: join(trial.dir, 'prompt.md') };
  }

  requests(trial: TrialEnv): Promise<ProxyLogEntry[]> {
    return readLog(this.logFile, trial.id);
  }

  async stop(): Promise<void> {
    await this.proxy?.close();
    this.proxy = null;
  }
}

// ---- container ----

const LIMITS = ['--cpus', '2', '--memory', '4g', '--pids-limit', '512', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges'];
const TOOLS_VOLUME = 'agentkit-mise';
const PROXY_PORT = 8080;

export class ContainerSandbox implements Sandbox {
  readonly kind = 'container' as const;
  private readonly docker = process.env.AGENTKIT_DOCKER ?? 'docker';
  private readonly net: string;
  private readonly proxyName: string;
  private readonly logFile: string;
  private readonly runId: string;
  private readonly scratch: string;
  private image = '';
  private started = false;

  constructor(runId: string, scratch: string) {
    this.runId = runId;
    this.scratch = scratch;
    this.net = `agentkit-eval-${runId}`;
    // Lowercase: clients lowercase hostnames before matching NO_PROXY, and run ids contain uppercase.
    this.proxyName = `agentkit-proxy-${runId}`.toLowerCase();
    this.logFile = join(scratch, 'proxy-log', 'requests.jsonl');
  }

  private get proxyBase(): string {
    return `http://${this.proxyName}:${PROXY_PORT}`;
  }

  private async dockerCmd(args: string[]): Promise<{ ok: boolean; out: string }> {
    try {
      const { stdout, stderr } = await execFileP(this.docker, args, { maxBuffer: 64 * 1024 * 1024, env: subprocessEnv() });
      return { ok: true, out: `${stdout}${stderr}` };
    } catch (e) {
      const err = e as { stdout?: string; stderr?: string; message: string };
      return { ok: false, out: `${err.stdout ?? ''}${err.stderr ?? ''}` || err.message };
    }
  }

  private async must(args: string[], what: string): Promise<string> {
    const r = await this.dockerCmd(args);
    if (!r.ok) throw new Error(`container sandbox: ${what} failed: ${r.out.trim().split('\n').slice(-5).join(' | ')}`);
    return r.out;
  }

  private user(): string {
    return `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`;
  }

  // Fails before any side effect when the runtime is not reachable.
  static async check(docker = process.env.AGENTKIT_DOCKER ?? 'docker'): Promise<void> {
    try {
      await execFileP(docker, ['info'], { env: subprocessEnv() });
    } catch {
      throw new Error('container runtime not running; start it with `colima start` (or use --sandbox host)');
    }
  }

  async start(): Promise<void> {
    await ContainerSandbox.check(this.docker);
    const dockerfile = await readFile(join(DOCKERFILE_DIR, 'Dockerfile'), 'utf8');
    this.image = `agentkit-eval:${createHash('sha256').update(dockerfile).digest('hex').slice(0, 12)}`;
    if (!(await this.dockerCmd(['image', 'inspect', this.image])).ok) {
      await this.must(['build', '-t', this.image, DOCKERFILE_DIR], 'image build');
    }
    await this.must(['volume', 'create', TOOLS_VOLUME], 'tools volume');
    await this.must(['network', 'create', '--internal', this.net], 'network create');
    this.started = true;

    // The proxy file is copied out of the package: Node will not strip types under node_modules.
    const proxyDir = join(this.scratch, 'proxy');
    await mkdir(proxyDir, { recursive: true });
    const here = fileURLToPath(import.meta.url);
    const proxyFile = `proxy${extname(here)}`;
    await copyFile(join(dirname(here), proxyFile), join(proxyDir, proxyFile));
    await mkdir(dirname(this.logFile), { recursive: true });
    await writeFile(this.logFile, '');

    const env: string[] = [`AGENTKIT_PROXY_ALLOW=${allowFromEnv().join(',')}`];
    for (const k of ['AGENTKIT_NPM_UPSTREAM', 'AGENTKIT_CRATES_INDEX_UPSTREAM', 'AGENTKIT_CRATES_DL_UPSTREAM']) {
      if (process.env[k]) env.push(`${k}=${process.env[k]}`);
    }
    await this.must(
      [
        'run',
        '-d',
        '--rm',
        '--name',
        this.proxyName,
        '--label',
        'agentkit.phase=proxy',
        '--network',
        this.net,
        '--user',
        this.user(),
        ...LIMITS,
        '--read-only',
        '-v',
        `${proxyDir}:/opt/agentkit:ro`,
        '-v',
        `${dirname(this.logFile)}:/log`,
        ...env.flatMap((e) => ['-e', e]),
        this.image,
        'node',
        `/opt/agentkit/${proxyFile}`,
        '--port',
        String(PROXY_PORT),
        '--log',
        '/log/requests.jsonl',
      ],
      'proxy start',
    );
    // Second network: the proxy reaches the internet; agents on the internal network reach only the proxy.
    await this.must(['network', 'connect', 'bridge', this.proxyName], 'proxy network');
  }

  async prepare(trial: TrialEnv): Promise<void> {
    await mkdir(join(trial.dir, 'cargo'), { recursive: true });
    await writeFile(join(trial.dir, 'cargo', 'config.toml'), cargoConfig(this.proxyBase, trial.id));
  }

  async setupCommand(trial: TrialEnv, setupCmd: string | undefined): Promise<string | null> {
    const exists = (f: string) =>
      readFile(join(trial.repo, f)).then(
        () => true,
        () => false,
      );
    const mise = (await exists('mise.toml')) || (await exists('.mise.toml'));
    const parts = [mise ? 'mise install' : '', setupCmd ?? ''].filter(Boolean);
    return parts.length ? parts.join(' && ') : null;
  }

  paths(_trial: TrialEnv) {
    return { workdir: '/work', promptFile: '/trial/prompt.md' };
  }

  async exec(phase: Phase, trial: TrialEnv, cmd: string, opts: ExecOpts): Promise<ShellResult> {
    const name = `agentkit-${this.runId}-${trial.id}-${phase}`.slice(0, 120);
    const args = [
      'run',
      '--rm',
      '--name',
      name,
      '--label',
      `agentkit.phase=${phase}`,
      '--user',
      this.user(),
      ...LIMITS,
      '--read-only',
      // exec: toolchain installers (rustup-init) and build scripts run from these; Docker defaults to noexec.
      '--tmpfs',
      '/tmp:exec',
      '--tmpfs',
      '/home/agent:exec',
      '-e',
      'HOME=/home/agent',
      // Toolchains and mise's download cache live on the tools volume; HOME is per-container.
      '-e',
      'MISE_DATA_DIR=/opt/mise',
      '-e',
      'MISE_CACHE_DIR=/opt/mise/cache',
      '-e',
      'MISE_CARGO_HOME=/opt/mise/cargo',
      '-e',
      'MISE_RUSTUP_HOME=/opt/mise/rustup',
      '-e',
      'RUSTUP_HOME=/opt/mise/rustup',
      '-e',
      'MISE_TRUSTED_CONFIG_PATHS=/work',
      '-e',
      'MISE_YES=1',
      '-v',
      `${trial.repo}:/work`,
      '-v',
      `${trial.dir}:/trial`,
      '-v',
      `${TOOLS_VOLUME}:/opt/mise${phase === 'setup' ? '' : ':ro'}`,
      '-w',
      '/work',
    ];
    // Cargo reads /.cargo/config.toml from any working directory, whatever CARGO_HOME the toolchain shim sets.
    if (phase !== 'setup') args.push('-v', `${join(trial.dir, 'cargo')}:/.cargo:ro`);
    if (phase === 'agent') {
      args.push('--network', this.net);
      const vars: Record<string, string> = {
        ...trialVars(this.proxyBase, trial.id, '/trial'),
        HTTPS_PROXY: this.proxyBase,
        HTTP_PROXY: this.proxyBase,
        NO_PROXY: this.proxyName,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      };
      for (const [k, v] of Object.entries(vars)) args.push('-e', `${k}=${v}`);
      // By name only: docker reads the value from its own environment, so it never appears in argv.
      if (process.env.CLAUDE_CODE_OAUTH_TOKEN) args.push('-e', 'CLAUDE_CODE_OAUTH_TOKEN');
    } else if (phase === 'grader') {
      args.push('--network', 'none', '-e', 'CARGO_HOME=/trial/cargo', '-e', 'CARGO_NET_OFFLINE=true', '-e', 'npm_config_offline=true');
    }
    args.push(this.image, 'sh', '-c', cmd);

    const line = [this.docker, ...args].map(shq).join(' ');
    const r = await runShell(line, { cwd: trial.dir, timeoutMs: opts.timeoutMs, outFile: opts.outFile });
    if (r.timedOut) await this.dockerCmd(['rm', '-f', name]);
    return r;
  }

  requests(trial: TrialEnv): Promise<ProxyLogEntry[]> {
    return readLog(this.logFile, trial.id);
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    await this.dockerCmd(['rm', '-f', this.proxyName]);
    await this.dockerCmd(['network', 'rm', this.net]);
    this.started = false;
  }
}

export function createSandbox(kind: SandboxKind, runId: string, scratch: string): Sandbox {
  return kind === 'container' ? new ContainerSandbox(runId, scratch) : new HostSandbox(scratch);
}
