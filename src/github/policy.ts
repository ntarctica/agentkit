// PR policy: risk tier from deterministic rules, plus the checks a PR must pass before it can merge.
// Pure: the pr-policy command and `agentkit pr create` gather the facts and call evaluate().
import type { ContributorFacts } from './contributor.ts';
import { contributorRule } from './contributor.ts';
import type { DepChange } from './depchange.ts';
import { dependencyFile, ROOT_LOCKFILES } from './depchange.ts';
import { matchesAny, pathKey } from './glob.ts';

export interface PrConfig {
  bot?: { slug: string; userId?: number };
  owners?: string[]; // GitHub users or teams whose approval CODEOWNERS requires for high-risk paths
  risk: { high: string[]; maxLowLines: number; maxLowFiles: number };
  ui: string[];
  yolo?: { keep?: string[] }; // extra paths that wait for a person even in yolo mode
}

export interface PrFile {
  path: string;
  additions: number;
  deletions: number;
  status?: string; // GitHub file status; 'removed' files are exempt from the visuals rule
}

export interface PrReview {
  login: string;
  type: string; // 'User' | 'Bot'
  state: string; // APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED
}

export interface ReviewFinding {
  id: string;
  severity: 'blocking' | 'major' | 'minor';
  file: string;
  line?: number;
  claim: string;
  evidence: string;
  resolution?: { kind: 'fixed'; commit: string } | { kind: 'dismissed'; reason: string };
  recheck?: 'resolved' | 'open';
}

export interface ReviewRecord {
  version: 1;
  base: string;
  head: string;
  findings: ReviewFinding[];
}

export interface PolicyInput {
  title: string;
  body: string;
  labels: string[];
  files: PrFile[];
  reviews: PrReview[];
  botLogin: string;
  author?: string;
  assignees?: string[];
  bots?: string[]; // logins the API reports as type Bot (author, assignees)
  config: PrConfig;
  contributors?: ContributorFacts; // absent: the contributor rule is not evaluated
  deps?: DepChange | null; // absent: manifests and lockfiles count as high-risk paths
  yoloUntil?: string | null; // AGENTKIT_YOLO_UNTIL repository variable, YYYY-MM-DD
  now?: Date;
}

export interface YoloState {
  active: boolean;
  reason: string;
}

export interface PolicyResult {
  tier: 'low' | 'high';
  reasons: string[];
  failures: string[];
  ok: boolean;
  merge: 'auto' | 'human';
  yolo: YoloState;
}

export const SECTIONS = ['Summary', 'Risk', 'Brief and design', 'Tests and gates', 'Visuals', 'Review'] as const;
export const COMMIT_TYPES = ['feat', 'fix', 'refactor', 'perf', 'test', 'docs', 'build', 'ci', 'chore', 'revert'] as const;
const TITLE = new RegExp(`^(${COMMIT_TYPES.join('|')})(\\([a-z0-9-]+\\))?!?: \\S`);
const MAX_TITLE = 72;
// High risk whatever the config says: a PR must not be able to relax the rules that judge it, point the package
// managers at another registry, or change a lockfile the dependency audit does not read (only root lockfiles).
export const ALWAYS_HIGH = [
  '.agentkit/pr.json',
  '.agentkit/deps.json',
  '.npmrc',
  '**/.npmrc',
  '.cargo',
  '**/.cargo',
  '.cargo/**',
  '**/.cargo/**',
  'npm-shrinkwrap.json',
  '**/npm-shrinkwrap.json',
  '*/**/package-lock.json',
  '*/**/Cargo.lock',
  '**/.yarnrc.yml',
  '**/.yarnrc',
  '**/bunfig.toml',
  '**/pnpm-workspace.yaml',
  '**/.pnpmfile.cjs',
  // mise: the pr-policy job sets up its toolchain from these, read from the base branch after a merge.
  'mise.toml',
  '.mise.toml',
  'mise.*.toml',
  '.mise.*.toml',
  'mise',
  'mise/**',
  '.mise',
  '.mise/**',
  '.config/mise.toml',
  '.config/mise.*',
  '.config/mise',
  '.config/mise/**',
  '.tool-versions',
];
// Harness and policy: the files an agent could change to switch off its own checks. They wait for a person
// even in yolo mode, and CODEOWNERS covers them.
export const YOLO_PROTECTED = [
  '.agentkit/pr.json',
  '.agentkit/deps.json',
  '.agentkit/shape.json',
  '.agentkit/lock.json',
  '.agentkit/project.md',
  // A directory pattern also lists the directory itself: `x/**` does not match a file or symlink named `x`.
  '.agentkit/bin',
  '.agentkit/bin/**',
  '.agentkit/hooks',
  '.agentkit/hooks/**',
  '.github/workflows',
  '.github/workflows/**',
  '.github/CODEOWNERS',
  '.githooks',
  '.githooks/**',
  '.claude',
  '.claude/**',
  'verbs',
  'verbs/**',
  'AGENTS.md',
  'CLAUDE.md',
  // The pr-policy job sets up its toolchain from these on the base branch: every file mise loads.
  'mise.toml',
  '.mise.toml',
  'mise.*.toml',
  '.mise.*.toml',
  'mise',
  'mise/**',
  '.mise',
  '.mise/**',
  '.config/mise.toml',
  '.config/mise.*',
  '.config/mise',
  '.config/mise/**',
  '.tool-versions',
];
// In agentkit's own repository, pr-policy runs the repository's own code from the base branch (see the CI
// workflow), so the gate's implementation stays gated: a merged change there would judge every later PR.
export const SELF_HOSTED_PROTECTED = ['src/**', 'bin/**', 'kit/**', 'package.json', 'package-lock.json'];
export const YOLO_MAX_DAYS = 30;

// pr.json `yolo.keep` as a list of patterns: a single string is one pattern; non-strings are dropped.
export function yoloKeep(raw: unknown): string[] {
  const keep = (raw as { keep?: unknown } | null | undefined)?.keep;
  if (typeof keep === 'string') return [keep];
  return Array.isArray(keep) ? keep.filter((k): k is string => typeof k === 'string') : [];
}
const DAY_MS = 86_400_000;

// Directories named by the literal prefix of each pattern: a file or symlink that replaces `.github` or `.agentkit`
// changes what every pattern below it protects, though no pattern matches the path itself.
function parentDirs(patterns: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const p of patterns) {
    const segs = p.replace(/^\.\//, '').split('/');
    const wild = segs.findIndex((s) => /[*?]/.test(s));
    const n = wild === -1 ? segs.length - 1 : wild;
    for (let k = 1; k <= n; k++) out.add(segs.slice(0, k).join('/'));
  }
  return out;
}

// Every protected list and risk.high compare in pathKey form, for the tier and for yolo: `.NPMRC`, `VERBS/check`
// and a fullwidth `.ａgentkit/pr.json` match like the paths they imitate.
export const protects = (path: string, patterns: readonly string[]): boolean => {
  const keys = patterns.map(pathKey);
  return matchesAny(pathKey(path), keys) || parentDirs(keys).has(pathKey(path));
};
export const alwaysHigh = (path: string): boolean => protects(path, ALWAYS_HIGH);
const RECORD = /<!--\s*agentkit-review\s+(\{.*?\})\s*-->/s;

export const DEFAULT_CONFIG: PrConfig = {
  risk: {
    high: [
      '.github/**',
      '.githooks/**',
      '.agentkit/**',
      '.claude/**',
      'AGENTS.md',
      'CLAUDE.md',
      'verbs/**',
      'mise.toml',
      'package.json',
      'package-lock.json',
      'pnpm-lock.yaml',
      'yarn.lock',
      'Cargo.toml',
      'Cargo.lock',
      '**/migrations/**',
      '**/auth/**',
      'Dockerfile',
      '**/Dockerfile',
      'infra/**',
      'terraform/**',
    ],
    maxLowLines: 400,
    maxLowFiles: 25,
  },
  ui: [],
};

// `## Name` headings to their content (HTML comments kept, surrounding whitespace trimmed).
export function sections(body: string): Map<string, string> {
  const out = new Map<string, string>();
  let name: string | null = null;
  let buf: string[] = [];
  const flush = () => {
    if (name !== null) out.set(name, buf.join('\n').trim());
  };
  for (const line of body.split(/\r?\n/)) {
    const m = /^##\s+(.+?)\s*$/.exec(line);
    if (m) {
      flush();
      name = m[1];
      buf = [];
    } else if (name !== null) buf.push(line);
  }
  flush();
  return out;
}

// HTML comments removed until none remain: a single pass leaves `<!--` behind for nested input like `<!-<!---->-`.
export function withoutComments(text: string): string {
  let out = text;
  for (;;) {
    const next = out.replace(/<!--[\s\S]*?-->/g, '');
    if (next === out) return out;
    out = next;
  }
}

export function missingSections(body: string): string[] {
  const s = sections(body);
  return SECTIONS.filter((n) => !s.has(n));
}

export function parseReviewRecord(body: string): { record: ReviewRecord | null; error: string | null } {
  const m = RECORD.exec(body);
  if (!m) return { record: null, error: 'review record missing: add <!-- agentkit-review {...} --> to the Review section' };
  try {
    const r = JSON.parse(m[1]) as ReviewRecord;
    if (r.version !== 1 || !Array.isArray(r.findings))
      return { record: null, error: 'review record: expected {version: 1, findings: [...]}' };
    return { record: r, error: null };
  } catch {
    return { record: null, error: 'review record: invalid JSON' };
  }
}

// Risk tier from the diff, labels and review record. Labels can raise the tier; risk:low is ignored.
// Manifests at any depth are high risk. A dependency-only change (`deps`) exempts its manifests and root
// lockfiles, except ALWAYS_HIGH, YOLO_PROTECTED and yolo.keep paths; yolo.keep includes agentkit's own manifest
// and lockfile when it runs on itself.
export function riskTier(input: Pick<PolicyInput, 'files' | 'labels' | 'body' | 'config' | 'deps'>): {
  tier: 'low' | 'high';
  reasons: string[];
} {
  const { files, labels, config, deps } = input;
  const reasons: string[] = [];
  const never = [...YOLO_PROTECTED, ...(config.yolo?.keep ?? [])];
  const exempt = new Set((deps?.exempt ?? []).filter((p) => !alwaysHigh(p) && !protects(p, never)));
  // A manifest at any depth, test fixtures included, is high risk unless the dependency check exempts it.
  const high = (p: string) => protects(p, config.risk.high) || alwaysHigh(p) || dependencyFile(p);
  const risky = files.filter((f) => !exempt.has(f.path) && high(f.path)).map((f) => f.path);
  if (risky.length)
    reasons.push(`high-risk paths: ${risky.slice(0, 5).join(', ')}${risky.length > 5 ? ` and ${risky.length - 5} more` : ''}`);
  const counted = files.filter((f) => !(exempt.has(f.path) && ROOT_LOCKFILES.includes(f.path)));
  const lines = counted.reduce((s, f) => s + f.additions + f.deletions, 0);
  if (lines > config.risk.maxLowLines) reasons.push(`${lines} changed lines > ${config.risk.maxLowLines}`);
  if (files.length > config.risk.maxLowFiles) reasons.push(`${files.length} changed files > ${config.risk.maxLowFiles}`);
  if (labels.includes('risk:high')) reasons.push('labelled risk:high');
  const { record } = parseReviewRecord(input.body);
  for (const f of record?.findings ?? []) {
    if (f.severity === 'blocking' && f.recheck === 'open') reasons.push(`blocking finding ${f.id} is still open after recheck`);
  }
  const tier = reasons.length ? 'high' : 'low';
  // Shown, never counted: the dependency verdict explains the tier but does not set it.
  if (deps && (exempt.size || !deps.exempt.length)) reasons.push(deps.reason);
  return { tier, reasons };
}

// Logins of people whose latest review state is APPROVED; a later CHANGES_REQUESTED or DISMISSED cancels an approval.
function approvers(reviews: PrReview[]): string[] {
  const latest = new Map<string, PrReview>();
  for (const r of reviews) {
    if (r.state === 'COMMENTED' || r.state === 'PENDING') continue;
    latest.set(r.login, r);
  }
  return [...latest.values()].filter((r) => r.state === 'APPROVED' && r.type === 'User').map((r) => r.login);
}

// Parses YYYY-MM-DD as a UTC calendar date; null if malformed or not a real date.
export function parseDay(s: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.toISOString().slice(0, 10) === s ? d : null;
}

// Yolo is on through the end of `until` (UTC), and only when `until` is at most YOLO_MAX_DAYS days ahead.
export function yoloState(until: string | null | undefined, now: Date = new Date()): YoloState {
  if (!until?.trim()) return { active: false, reason: 'yolo is off' };
  const day = parseDay(until.trim());
  if (!day) return { active: false, reason: `yolo is off: invalid date "${until}" (expected YYYY-MM-DD)` };
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const date = day.toISOString().slice(0, 10);
  if (day.getTime() < today) return { active: false, reason: `yolo is off: expired on ${date}` };
  if (day.getTime() - today > YOLO_MAX_DAYS * DAY_MS)
    return { active: false, reason: `yolo is off: ${date} is more than ${YOLO_MAX_DAYS} days away` };
  return { active: true, reason: `yolo is on until ${date}` };
}

// A field counts when its label starts a line (optionally bulleted or bold) and its value is not a bare
// `<placeholder>` left from the template.
function filled(text: string, label: string): boolean {
  return text.split('\n').some((line) => {
    const m = new RegExp(`^\\s*(?:[-*]\\s+)?(?:\\*\\*)?${label}:(?:\\*\\*)?[ \\t]*(.*)$`).exec(line);
    const value = m?.[1].trim() ?? '';
    return value !== '' && !/^<[^>]*>$/.test(value);
  });
}

// The approved design in compact form: Goal and Alternatives lines with text, or a Trivial line with a reason.
function hasDesign(text: string): boolean {
  return (filled(text, 'Goal') && filled(text, 'Alternatives')) || filled(text, 'Trivial');
}

export function evaluate(input: PolicyInput): PolicyResult {
  const failures: string[] = [];
  const risk = riskTier(input);
  // A new or returning person raises the tier and waits for an owner whatever yolo says.
  const newcomer = contributorRule(input);
  const reasons = newcomer ? [...risk.reasons, newcomer.reason] : risk.reasons;
  const tier = newcomer ? 'high' : risk.tier;
  const yolo = yoloState(input.yoloUntil, input.now);
  const protectedPaths = [...YOLO_PROTECTED, ...(input.config.yolo?.keep ?? [])];
  const touched = input.files.filter((f) => alwaysHigh(f.path) || protects(f.path, protectedPaths)).map((f) => f.path);
  const merge: PolicyResult['merge'] = !newcomer && (tier === 'low' || (yolo.active && touched.length === 0)) ? 'auto' : 'human';

  if (!TITLE.test(input.title)) {
    failures.push(`title: expected Conventional Commits "type(scope): subject" with type one of ${COMMIT_TYPES.join(', ')}`);
  }
  if (input.title.length > MAX_TITLE) failures.push(`title: ${input.title.length} characters; at most ${MAX_TITLE}`);

  const s = sections(input.body);
  for (const name of SECTIONS) {
    if (!s.has(name)) failures.push(`description: missing section "## ${name}"`);
    else if (!withoutComments(s.get(name) ?? '').trim()) failures.push(`description: section "## ${name}" is empty`);
  }

  const brief = withoutComments(s.get('Brief and design') ?? '');
  if (s.has('Brief and design') && !hasDesign(brief)) {
    failures.push(
      'description: "## Brief and design" needs the approved design (Goal:, Design:, Alternatives:, Risks:) or "Trivial: <reason>"',
    );
  }

  const { record, error } = parseReviewRecord(input.body);
  if (error) failures.push(error);
  for (const f of record?.findings ?? []) {
    if (f.severity !== 'blocking') continue;
    if (!f.resolution)
      failures.push(`review: blocking finding ${f.id} has no resolution (fixed with a commit, or dismissed with a reason)`);
    else if (f.resolution.kind === 'dismissed' && !f.resolution.reason?.trim())
      failures.push(`review: blocking finding ${f.id} is dismissed without a reason`);
    else if (f.resolution.kind === 'fixed' && !f.recheck) failures.push(`review: fixed blocking finding ${f.id} has no recheck`);
  }

  const ui = input.files.filter((f) => f.status !== 'removed' && matchesAny(f.path, input.config.ui)).map((f) => f.path);
  if (ui.length) {
    const visuals = s.get('Visuals') ?? '';
    const images = visuals.match(/!\[[^\]]*\]\([^)]+\)/g) ?? [];
    if (!/before/i.test(visuals) || !/after/i.test(visuals) || images.length < 2) {
      failures.push(`visuals: UI files changed (${ui.slice(0, 3).join(', ')}); add Before and After images to "## Visuals"`);
    }
  }

  const approved = approvers(input.reviews);
  if (newcomer) {
    if (!filled(brief, 'Catch-up')) failures.push(newcomer.catchUpFailure);
    if (!approved.some(newcomer.canApprove)) failures.push(newcomer.approvalFailure);
  } else if (merge === 'human') {
    const exclude = new Set([input.botLogin, input.author ?? ''].filter(Boolean));
    if (!approved.some((login) => !exclude.has(login))) {
      const why = yolo.active ? ` (${yolo.reason}, but protected paths changed: ${touched.slice(0, 5).join(', ')})` : '';
      failures.push(`high risk: needs an approving review from a person before merge${why}`);
    }
  }

  return { tier, reasons, failures, ok: failures.length === 0, merge, yolo };
}
