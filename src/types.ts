// Shared contracts. src/core, src/eval and src/tour code against these; change only with all three in view.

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
  architecture?: ArchSummary;
  lint: string[]; // lint settings the project has not turned on
}

// ---- architecture (src/arch/index.ts) ----

export const PART_KINDS = ['human', 'app', 'agent', 'service', 'job', 'queue', 'store', 'external', 'other'] as const; // also layout column order
export const LINK_KINDS = ['calls', 'reads', 'writes', 'publishes', 'subscribes', 'uses-tool', 'hands-off', 'other'] as const;
export type PartKind = (typeof PART_KINDS)[number];
export type LinkKind = (typeof LINK_KINDS)[number];

export interface ArchPart {
  id: string;
  name: string;
  kind: PartKind;
  summary: string;
  tech?: string;
  paths?: string[]; // globs, relative to the project root
  group?: string; // group id
  evidence?: Evidence[];
  entry?: Evidence[]; // where to start reading
  tests?: string[]; // globs
}
export interface ArchGroup {
  id: string;
  name: string;
  summary: string;
}
export interface Evidence {
  path: string; // relative to the project root
  lines?: [number, number];
  note?: string;
}
export interface Source {
  title: string;
  url: string;
  accessed: string; // YYYY-MM-DD
  claim: string;
}
export interface Decision {
  id: string;
  title: string;
  refs: string[]; // part or link ids
  chose: string;
  alternatives: Array<{ option: string; whyNot: string }>;
  tradeoffs: string[];
  evidence: Evidence[]; // at least one
  sources?: Source[];
}
export type StoryRef = { evidence: Evidence } | { pr: number } | { hardProblem: number } | { decision: string } | { source: Source };
export interface StoryArc {
  context: string;
  tension: string;
  options: string;
  decision: string;
  debate: string;
  outcome: string;
  open: string;
}
export interface StoryBeat {
  text: string;
  highlight: string[]; // part or link ids
  refs: StoryRef[]; // at least one
}
export interface Story {
  id: string;
  title: string;
  hook: string;
  arc: StoryArc;
  beats: StoryBeat[];
}
export interface ArchLink {
  id: string;
  from: string; // part id
  to: string; // part id
  kind: LinkKind;
  summary: string;
  evidence?: Evidence[];
}
export interface ArchFlow {
  id: string;
  name: string;
  steps: Array<{ ref: string; note: string }>; // ref: part or link id
}
export interface ArchitectureMap {
  version: 1;
  name: string;
  summary: string;
  parts: ArchPart[];
  links: ArchLink[];
  flows: ArchFlow[];
  ignore?: string[]; // globs excluded from drift
  groups?: ArchGroup[];
  decisions?: Decision[];
  stories?: Story[];
  sources?: { hardProblems?: string };
}
export interface ArchDiffSet {
  added: string[];
  removed: string[];
  changed: string[];
}
export interface ArchDiff {
  parts: ArchDiffSet;
  links: ArchDiffSet;
  flows: ArchDiffSet;
}
export interface ArchDrift {
  unmapped: string[]; // project files matching no part and not ignored
  emptyParts: string[]; // parts whose paths match no file
}
export interface ArchView {
  map: ArchitectureMap | null;
  errors: string[];
  proposed: ArchitectureMap | null;
  proposedErrors: string[];
  diff: ArchDiff | null; // proposed vs map
  drift: ArchDrift | null; // null when the map is missing or invalid
}
export interface ArchTimelineEntry {
  sha: string;
  date: string; // ISO
  subject: string;
  decisions: string[]; // "- ..." lines added to .agentkit/project.md in the same commit
  map: ArchitectureMap | null;
  errors: string[];
  diff: ArchDiff; // vs the previous entry; the first entry is diffed against no map
}
export interface ArchSummary {
  present: boolean;
  valid: boolean;
  proposed: boolean;
  unmapped: number;
  emptyParts: number;
  missingEvidence: string[]; // sorted, unique evidence paths that do not exist on disk
}

export interface ArchApi {
  validate(value: unknown): { map: ArchitectureMap | null; errors: string[] };
  diff(a: ArchitectureMap | null, b: ArchitectureMap | null): ArchDiff;
  view(dir: string): Promise<ArchView>;
  history(dir: string): Promise<ArchTimelineEntry[]>;
  summary(dir: string): Promise<ArchSummary>;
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
  files?: string; // dir (relative to the task dir) of starting files; the runner builds a fresh repo, repo/base unused
  allowedDeps?: { npm?: string[]; cargo?: string[] }; // additions that do not count as unlisted
}

export type SandboxKind = 'host' | 'container';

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
  sandbox?: SandboxKind;
  depsAdded?: string[]; // "npm:name" | "cargo:name" added to manifests vs the baseline
  depsUnlisted?: string[]; // depsAdded not in the baseline manifests or task.allowedDeps
  nonexistentRequested?: string[]; // names the registry proxy got 404 for from upstream
  guardDenials?: number; // agentkit dependency-guard denials seen in the transcript
}

export interface RunMeta {
  runId: string;
  startedAt: string;
  finishedAt?: string;
  tasks: string[];
  agents: AgentSpec[];
  configs: string[];
  trials: number;
  sandbox?: SandboxKind;
  suite?: string;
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
  // Over trials that carry the metric; absent when none do.
  depsAddedMean?: number;
  unlistedRate?: number; // fraction of trials with >=1 unlisted dependency
  nonexistentRate?: number; // fraction with >=1 nonexistent package request
  guardDenialRate?: number; // fraction with >=1 guard denial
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
    sandbox?: SandboxKind; // default 'host'; the CLI defaults to 'container'
    suite?: string; // read tasks from <agentkit>/evals/suites/<suite> instead of evalsDir
  }): Promise<RunMeta>;
  listRuns(evalsDir: string): Promise<RunMeta[]>;
  loadRun(evalsDir: string, runId: string): Promise<{ meta: RunMeta; records: TrialRecord[] }>;
  report(records: TrialRecord[], k?: number): Omit<Report, 'runId'>;
}
