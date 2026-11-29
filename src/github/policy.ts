// PR policy: risk tier from deterministic rules, plus the checks a PR must pass before it can merge.
// Pure: the pr-policy command and `agentkit pr create` gather the facts and call evaluate().
import { matchesAny } from '../arch/glob.ts';

export interface PrConfig {
  bot?: { slug: string; userId?: number };
  owners?: string[]; // GitHub users or teams whose approval CODEOWNERS requires for high-risk paths
  risk: { high: string[]; maxLowLines: number; maxLowFiles: number };
  ui: string[];
}

export interface PrFile {
  path: string;
  additions: number;
  deletions: number;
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
  config: PrConfig;
}

export interface PolicyResult {
  tier: 'low' | 'high';
  reasons: string[];
  failures: string[];
  ok: boolean;
}

export const SECTIONS = ['Summary', 'Risk', 'Brief and design', 'Tests and gates', 'Visuals', 'Review'] as const;
export const COMMIT_TYPES = ['feat', 'fix', 'refactor', 'perf', 'test', 'docs', 'build', 'ci', 'chore', 'revert'] as const;
const TITLE = new RegExp(`^(${COMMIT_TYPES.join('|')})(\\([a-z0-9-]+\\))?!?: \\S`);
const MAX_TITLE = 72;
// High risk whatever the config says: a PR must not be able to relax the rules that judge it.
export const ALWAYS_HIGH = ['.agentkit/pr.json'];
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
export function riskTier(input: Pick<PolicyInput, 'files' | 'labels' | 'body' | 'config'>): { tier: 'low' | 'high'; reasons: string[] } {
  const { files, labels, config } = input;
  const reasons: string[] = [];
  const high = [...config.risk.high, ...ALWAYS_HIGH];
  const risky = files.filter((f) => matchesAny(f.path, high)).map((f) => f.path);
  if (risky.length)
    reasons.push(`high-risk paths: ${risky.slice(0, 5).join(', ')}${risky.length > 5 ? ` and ${risky.length - 5} more` : ''}`);
  const lines = files.reduce((s, f) => s + f.additions + f.deletions, 0);
  if (lines > config.risk.maxLowLines) reasons.push(`${lines} changed lines > ${config.risk.maxLowLines}`);
  if (files.length > config.risk.maxLowFiles) reasons.push(`${files.length} changed files > ${config.risk.maxLowFiles}`);
  if (labels.includes('risk:high')) reasons.push('labelled risk:high');
  const { record } = parseReviewRecord(input.body);
  for (const f of record?.findings ?? []) {
    if (f.severity === 'blocking' && f.recheck === 'open') reasons.push(`blocking finding ${f.id} is still open after recheck`);
  }
  return { tier: reasons.length ? 'high' : 'low', reasons };
}

// Latest review state per reviewer decides; a later CHANGES_REQUESTED or DISMISSED cancels an approval.
function humanApproved(reviews: PrReview[], exclude: Set<string>): boolean {
  const latest = new Map<string, PrReview>();
  for (const r of reviews) {
    if (r.state === 'COMMENTED' || r.state === 'PENDING') continue;
    latest.set(r.login, r);
  }
  return [...latest.values()].some((r) => r.state === 'APPROVED' && r.type === 'User' && !exclude.has(r.login));
}

export function evaluate(input: PolicyInput): PolicyResult {
  const failures: string[] = [];
  const { tier, reasons } = riskTier(input);

  if (!TITLE.test(input.title)) {
    failures.push(`title: expected Conventional Commits "type(scope): subject" with type one of ${COMMIT_TYPES.join(', ')}`);
  }
  if (input.title.length > MAX_TITLE) failures.push(`title: ${input.title.length} characters; at most ${MAX_TITLE}`);

  const s = sections(input.body);
  for (const name of SECTIONS) {
    if (!s.has(name)) failures.push(`description: missing section "## ${name}"`);
    else if (!withoutComments(s.get(name) ?? '').trim()) failures.push(`description: section "## ${name}" is empty`);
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

  const ui = input.files.filter((f) => matchesAny(f.path, input.config.ui)).map((f) => f.path);
  if (ui.length) {
    const visuals = s.get('Visuals') ?? '';
    const images = visuals.match(/!\[[^\]]*\]\([^)]+\)/g) ?? [];
    if (!/before/i.test(visuals) || !/after/i.test(visuals) || images.length < 2) {
      failures.push(`visuals: UI files changed (${ui.slice(0, 3).join(', ')}); add Before and After images to "## Visuals"`);
    }
  }

  if (tier === 'high') {
    const exclude = new Set([input.botLogin, input.author ?? ''].filter(Boolean));
    if (!humanApproved(input.reviews, exclude)) failures.push('high risk: needs an approving review from a person before merge');
  }

  return { tier, reasons, failures, ok: failures.length === 0 };
}
