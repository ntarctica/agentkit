// Shared contracts. src/core, src/eval and src/ui code against these; change only with all three in view.

export const VERBS = ['fmt', 'check', 'test', 'contract', 'audit', 'build', 'run'] as const;
export type Verb = (typeof VERBS)[number];
export type VerbState = 'implemented' | 'stub' | 'missing';

// ---- core (src/core/index.ts) ----

export interface Lock {
  kit: { version: string; sha: string };
  config: string; // harness variant name; 'default' unless an eval overrides it
  files: Record<string, string>; // managed path -> sha256 of rendered content
}

export type DriftKind = 'modified' | 'missing' | 'stale' | 'orphaned';
// modified: on-disk content != lock hash (local edit). missing: managed file absent.
// stale: on-disk == lock, but current kit renders differently (needs sync). orphaned: in lock, kit no longer renders it.
export interface DriftEntry {
  path: string;
  kind: DriftKind;
}

export interface SyncOptions {
  force?: boolean; // overwrite 'modified' files
  kitDir?: string; // alternate kit root (eval harness variants); default <agentkit>/kit
  config?: string; // recorded in lock
  dryRun?: boolean;
}

export interface SyncResult {
  written: string[];
  removed: string[];
  unchanged: string[];
  conflicts: DriftEntry[]; // 'modified' entries left untouched because force was false
}

export interface ProjectStatus {
  name: string;
  path: string;
  managed: boolean; // has .agentkit/lock.json
  kitVersion?: string;
  kitSha?: string;
  current: boolean; // managed && drift.length === 0
  drift: DriftEntry[];
  verbs: Record<Verb, VerbState>;
}

export interface CoreApi {
  init(dir: string, opts?: SyncOptions): Promise<SyncResult>;
  sync(dir: string, opts?: SyncOptions): Promise<SyncResult>;
  verify(dir: string, opts?: Pick<SyncOptions, 'kitDir'>): Promise<DriftEntry[]>;
  status(dir: string): Promise<ProjectStatus>;
  discoverProjects(root: string): Promise<ProjectStatus[]>; // immediate subdirs that are git repos
}

// ---- eval (src/eval/index.ts) ----

export interface Task {
  id: string;
  repo: string; // absolute path or git URL
  base: string; // commit the agent starts from
  prompt: string; // intent-brief format
  graderFiles: string[]; // repo-relative; hidden from agent, restored before grading
  scopeFiles: string[]; // all files changed by the source commit; basis for outOfScopeFiles
  graderCmd: string; // exit 0 = pass; run in repo root after restoring graderFiles
  setupCmd?: string; // run before agent (e.g. npm ci)
  timeoutSec: number;
  meta: { source: string; category?: string; difficulty?: string; stack?: string };
}

export interface AgentSpec {
  id: string; // e.g. 'claude:claude-sonnet-5-5'
  adapter: 'claude' | 'codex' | 'cmd' | 'fake';
  model?: string;
  cmd?: string; // adapter 'cmd': shell template, {prompt_file} {workdir} substituted
}

export interface TrialRecord {
  runId: string;
  taskId: string;
  agent: string; // AgentSpec.id
  config: string; // harness variant: 'none' | 'default' | evals/configs/<name>
  trial: number;
  pass: boolean;
  graderExit: number | null;
  agentExit: number | null;
  durationMs: number;
  turns?: number;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  diffFiles: number;
  diffLines: number;
  outOfScopeFiles: number; // files touched outside dirs of graderFiles + files changed in the source commit
  error?: string;
  transcriptPath: string; // relative to run dir
  startedAt: string; // ISO
}

export interface RunMeta {
  runId: string;
  startedAt: string;
  finishedAt?: string;
  tasks: string[];
  agents: AgentSpec[];
  configs: string[];
  trials: number;
}

export interface CellStats {
  agent: string;
  config: string;
  tasks: number;
  n: number; // trials
  passes: number;
  passRate: number;
  wilson95: [number, number]; // pooled over trials; ignores within-task correlation
  taskCi95: [number, number]; // bootstrap over tasks of per-task pass rate; use for inference
  passAt1: number; // mean over tasks of per-task pass rate
  passHatK: number; // mean over tasks of C(c,k)/C(n,k): P(all k trials pass)
  k: number;
  costUsdTotal?: number;
  costPerSuccess?: number;
  medianDurationMs: number;
}

export interface Comparison {
  a: { agent: string; config: string };
  b: { agent: string; config: string };
  pairedTasks: number;
  meanDiff: number; // per-task pass rate, a - b
  ci95: [number, number]; // bootstrap over tasks
  significant: boolean; // CI excludes 0
}

export interface Report {
  runId: string;
  cells: CellStats[];
  comparisons: Comparison[];
}

export interface EvalApi {
  listTasks(evalsDir: string): Promise<Task[]>;
  mineTask(opts: { repo: string; commit: string; evalsDir: string; graderCmd: string; id?: string }): Promise<Task>;
  runEval(opts: {
    evalsDir: string;
    taskIds?: string[];
    agents: AgentSpec[];
    configs: string[];
    trials: number;
    concurrency?: number;
    onRecord?: (r: TrialRecord) => void;
  }): Promise<RunMeta>;
  listRuns(evalsDir: string): Promise<RunMeta[]>;
  loadRun(evalsDir: string, runId: string): Promise<{ meta: RunMeta; records: TrialRecord[] }>;
  report(records: TrialRecord[], k?: number): Omit<Report, 'runId'>;
}
