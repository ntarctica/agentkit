// `agentkit github` and `agentkit pr` commands, and the `pr-policy` CI entry point.
// Agent actions (push, open PR, upload visuals) authenticate as the GitHub App bot; `github setup`
// uses the human's own token because it changes repository security settings.
import { execFile } from 'node:child_process';
import { access, appendFile, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { subprocessEnv } from '../eval/agents.ts';
import type { Client } from './api.ts';
import { client, GitHubError, listAll, userToken } from './api.ts';
import { installationToken } from './app.ts';
import { assignRequester, withContributors } from './contributor.ts';
import type { PrConfig, PrFile, PrReview } from './policy.ts';
import {
  DEFAULT_CONFIG,
  evaluate,
  missingSections,
  parseDay,
  SELF_HOSTED_PROTECTED,
  YOLO_MAX_DAYS,
  yoloKeep,
  yoloState,
} from './policy.ts';

const execFileP = promisify(execFile);
const BASE = 'main';
const ASSETS_BRANCH = 'pr-assets';

async function git(dir: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await execFileP('git', ['-C', dir, ...args], { env: subprocessEnv(env), maxBuffer: 64 * 1024 * 1024 });
  return stdout.trim();
}

export interface Repo {
  owner: string;
  name: string;
  githubRemote: boolean; // origin points at github.com
}

export async function detectRepo(dir: string): Promise<Repo> {
  let url = '';
  try {
    url = await git(dir, ['remote', 'get-url', 'origin']);
  } catch {
    // no origin
  }
  const m = /github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?$/.exec(url);
  const override = process.env.AGENTKIT_GITHUB_REPO;
  if (override) {
    const [owner, name] = override.split('/');
    return { owner, name, githubRemote: m !== null };
  }
  if (!m) throw new Error('cannot tell the GitHub repository: origin is not a github.com URL (set AGENTKIT_GITHUB_REPO=owner/repo)');
  return { owner: m[1], name: m[2], githubRemote: true };
}

// Same test as the CI workflow uses to run pr-policy from the repository's own code.
async function selfHosted(dir: string): Promise<boolean> {
  try {
    await access(join(dir, 'bin', 'agentkit.js'));
    return /"name":\s*"agentkit"/.test(await readFile(join(dir, 'package.json'), 'utf8'));
  } catch {
    return false;
  }
}

export async function loadConfig(dir: string): Promise<PrConfig> {
  let cfg: PrConfig;
  try {
    const raw = JSON.parse(await readFile(join(dir, '.agentkit', 'pr.json'), 'utf8')) as Partial<PrConfig>;
    cfg = {
      bot: raw.bot,
      owners: raw.owners,
      risk: { ...DEFAULT_CONFIG.risk, ...(raw.risk ?? {}) },
      ui: raw.ui ?? DEFAULT_CONFIG.ui,
      yolo: { keep: yoloKeep(raw.yolo) },
    };
  } catch {
    cfg = { ...DEFAULT_CONFIG, yolo: { keep: [] } };
  }
  if (await selfHosted(dir)) cfg.yolo = { keep: [...(cfg.yolo?.keep ?? []), ...SELF_HOSTED_PROTECTED] };
  return cfg;
}

const botLogin = (cfg: PrConfig) => (cfg.bot?.slug ? `${cfg.bot.slug}[bot]` : '');

// ---- github token ----

export async function token(dir: string): Promise<number> {
  const repo = await detectRepo(dir);
  console.log(await installationToken(repo.owner, repo.name));
  return 0;
}

// ---- pr create ----

async function changedFiles(dir: string): Promise<PrFile[]> {
  const out = await git(dir, ['diff', '--numstat', '--no-renames', `origin/${BASE}...HEAD`]);
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [a, d, path] = line.split('\t');
      return { path, additions: a === '-' ? 0 : Number(a), deletions: d === '-' ? 0 : Number(d) };
    });
}

// Pushes as the bot: over HTTPS with the installation token for github.com remotes; other remotes as-is.
async function pushBranch(dir: string, repo: Repo, branch: string, tok: string): Promise<void> {
  if (!repo.githubRemote) {
    await git(dir, ['push', '-q', '-u', 'origin', `HEAD:refs/heads/${branch}`]);
    return;
  }
  const helper = '!f() { test "$1" = get && echo username=x-access-token && echo "password=$AGENTKIT_PUSH_TOKEN"; }; f';
  await git(
    dir,
    [
      '-c',
      'credential.helper=',
      '-c',
      `credential.helper=${helper}`,
      'push',
      '-q',
      `https://github.com/${repo.owner}/${repo.name}.git`,
      `HEAD:refs/heads/${branch}`,
    ],
    { AGENTKIT_PUSH_TOKEN: tok },
  );
  await git(dir, ['branch', '-q', '--set-upstream-to', `origin/${branch}`]).catch(() => {});
}

export async function prCreate(dir: string, opts: { title?: string; bodyFile?: string; draft?: boolean }): Promise<number> {
  if (!opts.title || !opts.bodyFile) {
    console.error('usage: agentkit pr create --title "type(scope): subject" --body-file <file> [--draft]');
    return 1;
  }
  const body = await readFile(opts.bodyFile, 'utf8');
  const missing = missingSections(body);
  if (missing.length) {
    console.error(`agentkit: PR description is missing sections: ${missing.join(', ')}. Start from .github/pull_request_template.md.`);
    return 1;
  }
  const branch = await git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch === BASE || branch === 'HEAD') {
    console.error(`agentkit: create a branch first; PRs cannot come from ${branch}`);
    return 1;
  }
  const cfg = await loadConfig(dir);
  const files = await changedFiles(dir);
  const repo = await detectRepo(dir);
  const tok = await installationToken(repo.owner, repo.name);
  await pushBranch(dir, repo, branch, tok);
  const gh = client(tok);
  const { data: pr } = await gh.request<{ number: number; html_url: string; node_id: string }>(
    'POST',
    `/repos/${repo.owner}/${repo.name}/pulls`,
    {
      title: opts.title,
      head: branch,
      base: BASE,
      body,
      draft: opts.draft === true,
    },
  );
  const assignee = await assignRequester(gh, repo.owner, repo.name, pr.number);
  const facts = { title: opts.title, body, labels: [], files, reviews: [], botLogin: botLogin(cfg), config: cfg };
  // Same tier as pr-policy; a history GitHub cannot read leaves the PR high risk.
  const { tier, reasons } = await withContributors(gh, repo.owner, repo.name, {
    ...facts,
    author: facts.botLogin,
    assignees: assignee ? [assignee] : [],
  })
    .then(evaluate)
    .catch((e: Error) => ({ tier: 'high', reasons: [`contributor history unreadable: ${e.message}`] }));
  await gh.request('POST', `/repos/${repo.owner}/${repo.name}/issues/${pr.number}/labels`, { labels: [`risk:${tier}`] });
  console.log(pr.html_url);
  if (tier === 'low') {
    await gh.graphql(
      'mutation($id: ID!) { enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: SQUASH }) { pullRequest { number } } }',
      { id: pr.node_id },
    );
    console.log('low risk: auto-merge enabled (squash); it merges when every required check passes');
  } else {
    console.log(
      `high risk (${reasons.join('; ')}): needs your approval; merge it yourself after approving. With yolo on, pr-policy enables auto-merge unless protected paths changed or the contributor rule applies.`,
    );
  }
  return 0;
}

// Follow-up commits on an open PR, pushed as the bot like `pr create`. Never pushes the base branch.
export async function prPush(dir: string): Promise<number> {
  const branch = await git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch === BASE || branch === 'HEAD') {
    console.error(`agentkit: refusing to push ${branch}; changes reach ${BASE} through a pull request`);
    return 1;
  }
  const repo = await detectRepo(dir);
  const tok = repo.githubRemote ? await installationToken(repo.owner, repo.name) : '';
  await pushBranch(dir, repo, branch, tok);
  console.log(`pushed ${branch}`);
  return 0;
}

// ---- pr update / assets / status ----

async function prNumber(gh: Client, repo: Repo, dir: string, explicit?: string): Promise<number> {
  if (explicit) return Number(explicit);
  const branch = await git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const { data } = await gh.request<Array<{ number: number }>>(
    'GET',
    `/repos/${repo.owner}/${repo.name}/pulls?head=${repo.owner}:${branch}&state=open`,
  );
  if (!data.length) throw new Error(`no open PR for branch ${branch}`);
  return data[0].number;
}

export async function prUpdate(dir: string, opts: { bodyFile?: string; pr?: string }): Promise<number> {
  if (!opts.bodyFile) {
    console.error('usage: agentkit pr update --body-file <file> [--pr N]');
    return 1;
  }
  const body = await readFile(opts.bodyFile, 'utf8');
  const repo = await detectRepo(dir);
  const gh = client(await installationToken(repo.owner, repo.name));
  const n = await prNumber(gh, repo, dir, opts.pr);
  await gh.request('PATCH', `/repos/${repo.owner}/${repo.name}/pulls/${n}`, { body });
  console.log(`updated #${n}`);
  return 0;
}

export async function prAssets(dir: string, files: string[], opts: { pr?: string }): Promise<number> {
  if (!files.length) {
    console.error('usage: agentkit pr assets <file>... [--pr N]');
    return 1;
  }
  const repo = await detectRepo(dir);
  const gh = client(await installationToken(repo.owner, repo.name));
  const n = await prNumber(gh, repo, dir, opts.pr);
  for (const f of files) {
    const name = basename(f);
    const path = `pr-${n}/${name}`;
    const content = (await readFile(join(dir, f))).toString('base64');
    const existing = await gh.request<{ sha?: string }>(
      'GET',
      `/repos/${repo.owner}/${repo.name}/contents/${path}?ref=${ASSETS_BRANCH}`,
      undefined,
      { allow: [404] },
    );
    await gh.request('PUT', `/repos/${repo.owner}/${repo.name}/contents/${path}`, {
      message: `chore: add ${name} for #${n}`,
      content,
      branch: ASSETS_BRANCH,
      ...(existing.status === 200 && existing.data?.sha ? { sha: existing.data.sha } : {}),
    });
    console.log(`![${name}](https://github.com/${repo.owner}/${repo.name}/blob/${ASSETS_BRANCH}/${path}?raw=true)`);
  }
  return 0;
}

// ---- policy (CI) ----

interface ApiPull {
  number: number;
  node_id: string;
  title: string;
  body: string | null;
  labels: Array<{ name: string }>;
  user: { login: string };
  assignees?: Array<{ login: string }>;
  head: { sha: string };
}

interface ApiFile {
  filename: string;
  previous_filename?: string;
  status?: string;
  additions: number;
  deletions: number;
}

// A rename is scored by both paths: moving a file out of a high-risk path is itself high risk. The old path
// is marked removed: nothing remains there to show in visuals.
export function toPrFiles(files: ApiFile[]): PrFile[] {
  return files.flatMap((f) => [
    { path: f.filename, additions: f.additions, deletions: f.deletions, ...(f.status ? { status: f.status } : {}) },
    ...(f.previous_filename && f.previous_filename !== f.filename
      ? [{ path: f.previous_filename, additions: 0, deletions: 0, status: 'removed' }]
      : []),
  ]);
}

async function pullFacts(gh: Client, owner: string, name: string, n: number, cfg: PrConfig) {
  const { data: pr } = await gh.request<ApiPull>('GET', `/repos/${owner}/${name}/pulls/${n}`);
  const files = await listAll<ApiFile>(gh, `/repos/${owner}/${name}/pulls/${n}/files`);
  const reviews = await listAll<{ user: { login: string; type: string } | null; state: string }>(
    gh,
    `/repos/${owner}/${name}/pulls/${n}/reviews`,
  );
  return {
    title: pr.title,
    body: pr.body ?? '',
    labels: pr.labels.map((l) => l.name),
    files: toPrFiles(files),
    reviews: reviews
      .filter((r) => r.user)
      .map((r) => ({ login: r.user?.login ?? '', type: r.user?.type ?? 'User', state: r.state }) as PrReview),
    botLogin: botLogin(cfg),
    author: pr.user.login,
    assignees: (pr.assignees ?? []).map((a) => a.login),
    config: cfg,
    nodeId: pr.node_id,
    headSha: pr.head.sha,
  };
}

const STATUS_CONTEXT = 'pr-policy';
const STATUS_DESCRIPTION_MAX = 140;

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

// The first failure leads; the count of the rest is appended only when it still fits in the description limit.
function failureDescription(failures: string[]): string {
  const first = truncate(failures[0] ?? 'policy failed', STATUS_DESCRIPTION_MAX);
  if (failures.length < 2) return first;
  const more = ` (+${failures.length - 1} more)`;
  return first.length + more.length <= STATUS_DESCRIPTION_MAX ? first + more : first;
}

// One status per context per commit: a later run replaces an earlier verdict instead of adding a check run.
async function postStatus(gh: Client, owner: string, name: string, sha: string, state: string, description: string) {
  const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: run } = process.env;
  await gh.request('POST', `/repos/${owner}/${name}/statuses/${sha}`, {
    state,
    context: STATUS_CONTEXT,
    description,
    ...(server && repo && run ? { target_url: `${server}/${repo}/actions/runs/${run}` } : {}),
  });
}

export async function prPolicy(dir: string): Promise<number> {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  const tok = process.env.GITHUB_TOKEN;
  if (!eventPath || !tok) {
    console.error('pr-policy: runs in GitHub Actions (GITHUB_EVENT_PATH and GITHUB_TOKEN required)');
    return 1;
  }
  const event = JSON.parse(await readFile(eventPath, 'utf8')) as { pull_request?: { number: number }; repository?: { full_name: string } };
  if (!event.pull_request || !event.repository) {
    console.log('pr-policy: not a pull request event; nothing to check');
    return 0;
  }
  const [owner, name] = event.repository.full_name.split('/');
  const cfg = await loadConfig(dir);
  const gh = client(tok);
  let facts: Awaited<ReturnType<typeof pullFacts>>;
  try {
    facts = await pullFacts(gh, owner, name, event.pull_request.number, cfg);
  } catch (e) {
    console.error(`pr-policy: could not read the pull request: ${(e as Error).message}`);
    return 1;
  }
  // A fork PR gets a read-only token: no status can be posted, so the job's exit code carries the verdict.
  let statuses = true;
  try {
    await postStatus(gh, owner, name, facts.headSha, 'pending', 'evaluating');
  } catch (e) {
    if (!(e instanceof GitHubError && e.status === 403)) {
      console.error(`pr-policy: could not publish the commit status: ${(e as Error).message}`);
      return 1;
    }
    statuses = false;
    console.error('pr-policy: the token cannot write commit statuses (fork PR?); the verdict is this job’s exit code');
  }
  try {
    return await prPolicyVerdict(gh, owner, name, facts, statuses);
  } catch (e) {
    const message = (e as Error).message;
    console.error(`pr-policy: ${message}`);
    // Never leave the required status at pending.
    if (statuses) await postStatus(gh, owner, name, facts.headSha, 'error', clip(`pr-policy failed: ${message}`)).catch(() => {});
    return 1;
  }
}

const clip = (s: string) => (s.length <= 140 ? s : `${s.slice(0, 139)}…`);

async function prPolicyVerdict(
  gh: Client,
  owner: string,
  name: string,
  facts: Awaited<ReturnType<typeof pullFacts>>,
  statuses: boolean,
): Promise<number> {
  // The workflow passes the repository variable set by `agentkit yolo`; a PR cannot change it.
  const result = evaluate({ ...(await withContributors(gh, owner, name, facts)), yoloUntil: process.env.AGENTKIT_YOLO_UNTIL });
  const lines = [
    '## pr-policy',
    '',
    `Risk tier: **${result.tier}**${result.reasons.length ? ` (${result.reasons.join('; ')})` : ''}`,
    '',
    `Yolo: ${result.yolo.reason}. Merge: ${result.merge === 'auto' ? 'automatic when checks pass' : 'needs a person'}.`,
    '',
    result.ok ? 'All checks pass.' : 'Failures:',
    ...result.failures.map((f) => `- ${f}`),
    '',
  ];
  const text = lines.join('\n');
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, text);
  console.log(text);
  if (!statuses) return result.ok ? 0 : 1;
  await postStatus(
    gh,
    owner,
    name,
    facts.headSha,
    result.ok ? 'success' : 'failure',
    result.ok ? `${result.tier} risk: all checks pass` : failureDescription(result.failures),
  );
  // `pr create` enables auto-merge for low risk; a high-risk PR cleared by yolo gets it here.
  if (result.ok && result.tier === 'high' && result.merge === 'auto') {
    try {
      await gh.graphql(
        'mutation($id: ID!) { enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: SQUASH }) { pullRequest { number } } }',
        { id: facts.nodeId },
      );
      console.log('pr-policy: yolo: auto-merge enabled (squash)');
    } catch (e) {
      console.log(`pr-policy: yolo: could not enable auto-merge: ${(e as Error).message}`);
    }
  }
  return 0;
}

export async function prStatus(dir: string, opts: { pr?: string }): Promise<number> {
  const repo = await detectRepo(dir);
  const gh = client(await installationToken(repo.owner, repo.name));
  const n = await prNumber(gh, repo, dir, opts.pr);
  const facts = await pullFacts(gh, repo.owner, repo.name, n, await loadConfig(dir));
  const result = evaluate(await withContributors(gh, repo.owner, repo.name, facts));
  console.log(`#${n}: ${result.tier} risk${result.reasons.length ? ` (${result.reasons.join('; ')})` : ''}`);
  for (const f of result.failures) console.log(`  - ${f}`);
  if (result.ok) console.log('  policy: ok');
  return 0;
}

// ---- github setup ----

// Code-owner review is required when pr.json names owners: GitHub then demands an owner approval for the
// CODEOWNERS paths (read from the base branch), which a PR cannot bypass by editing its own CI workflow.
export function desiredRuleset(cfg: PrConfig) {
  return {
    name: 'agentkit',
    target: 'branch',
    enforcement: 'active',
    bypass_actors: [] as unknown[],
    conditions: { ref_name: { include: [`refs/heads/${BASE}`], exclude: [] as string[] } },
    rules: [
      {
        type: 'pull_request',
        parameters: {
          required_approving_review_count: 0,
          dismiss_stale_reviews_on_push: true,
          require_code_owner_review: (cfg.owners ?? []).length > 0,
          require_last_push_approval: false,
          required_review_thread_resolution: false,
          allowed_merge_methods: ['squash'],
        },
      },
      {
        type: 'required_status_checks',
        parameters: {
          strict_required_status_checks_policy: false,
          required_status_checks: [{ context: 'gate' }, { context: 'pr-policy' }],
        },
      },
      { type: 'non_fast_forward' },
      { type: 'deletion' },
    ],
  };
}

const REPO_SETTINGS = {
  allow_squash_merge: true,
  allow_merge_commit: false,
  allow_rebase_merge: false,
  allow_auto_merge: true,
  delete_branch_on_merge: true,
  squash_merge_commit_title: 'PR_TITLE',
  squash_merge_commit_message: 'PR_BODY',
};

const LABELS = [
  { name: 'risk:low', color: '2da44e', description: 'agentkit: auto-merges when checks pass' },
  { name: 'risk:high', color: 'cf222e', description: 'agentkit: needs a human approval and merge' },
];

// Desired fields are a subset of what GitHub returns; compare only those.
function contains(actual: unknown, desired: unknown): boolean {
  if (Array.isArray(desired)) {
    return Array.isArray(actual) && actual.length === desired.length && desired.every((d, i) => contains(actual[i], d));
  }
  if (desired && typeof desired === 'object') {
    if (!actual || typeof actual !== 'object') return false;
    return Object.entries(desired).every(([k, v]) => contains((actual as Record<string, unknown>)[k], v));
  }
  return actual === desired;
}

export async function githubSetup(dir: string, opts: { dryRun?: boolean }): Promise<number> {
  const repo = await detectRepo(dir);
  const gh = client(await userToken());
  const base = `/repos/${repo.owner}/${repo.name}`;
  const plan: string[] = [];
  const act = async (what: string, fn: () => Promise<unknown>) => {
    plan.push(what);
    if (!opts.dryRun) await fn();
  };

  const RULESET = desiredRuleset(await loadConfig(dir));
  const { data: rulesets } = await gh.request<Array<{ id: number; name: string }>>('GET', `${base}/rulesets`);
  const existing = rulesets.find((r) => r.name === RULESET.name);
  if (!existing) await act(`create ruleset "${RULESET.name}" on ${BASE}`, () => gh.request('POST', `${base}/rulesets`, RULESET));
  else {
    const { data } = await gh.request('GET', `${base}/rulesets/${existing.id}`);
    if (!contains(data, RULESET))
      await act(`update ruleset "${RULESET.name}"`, () => gh.request('PUT', `${base}/rulesets/${existing.id}`, RULESET));
  }

  const { data: settings } = await gh.request('GET', base);
  if (!contains(settings, REPO_SETTINGS))
    await act('set merge options: squash only, auto-merge, delete merged branches', () => gh.request('PATCH', base, REPO_SETTINGS));

  const labels = await listAll<{ name: string }>(gh, `${base}/labels`);
  for (const l of LABELS) {
    if (!labels.some((x) => x.name === l.name)) await act(`create label ${l.name}`, () => gh.request('POST', `${base}/labels`, l));
  }

  const branch = await gh.request('GET', `${base}/branches/${ASSETS_BRANCH}`, undefined, { allow: [404] });
  if (branch.status === 404) {
    await act(`create orphan branch ${ASSETS_BRANCH} for PR images`, async () => {
      const { data: tree } = await gh.request<{ sha: string }>('POST', `${base}/git/trees`, {
        tree: [
          { path: 'README.md', mode: '100644', type: 'blob', content: 'Images and recordings attached to pull requests by agentkit.\n' },
        ],
      });
      const { data: commit } = await gh.request<{ sha: string }>('POST', `${base}/git/commits`, {
        message: 'chore: start pr-assets',
        tree: tree.sha,
        parents: [],
      });
      await gh.request('POST', `${base}/git/refs`, { ref: `refs/heads/${ASSETS_BRANCH}`, sha: commit.sha });
    });
  }

  const verb = opts.dryRun ? 'would' : 'did';
  if (!plan.length)
    console.log(`github setup: ${repo.owner}/${repo.name} already matches (ruleset, merge options, labels, ${ASSETS_BRANCH})`);
  for (const p of plan) console.log(`github setup: ${verb} ${p}`);
  return 0;
}

// ---- yolo ----

const YOLO_VAR = 'AGENTKIT_YOLO_UNTIL';
const YOLO_USAGE = 'usage: agentkit yolo [<days>d | YYYY-MM-DD | off]';

// The end date for `agentkit yolo <arg>`, or an error naming the fix. Checked before any request.
export function yoloUntil(arg: string, now: Date = new Date()): { until: string } | { error: string } {
  const days = /^(\d+)d$/.exec(arg);
  if (days && Number(days[1]) > YOLO_MAX_DAYS) return { error: `agentkit yolo: ${arg} is more than ${YOLO_MAX_DAYS} days away` };
  const until = days ? new Date(now.getTime() + Number(days[1]) * 86_400_000).toISOString().slice(0, 10) : arg;
  if (!parseDay(until)) return { error: YOLO_USAGE };
  const state = yoloState(until, now);
  if (state.active) return { until };
  if (/expired/.test(state.reason)) return { error: `agentkit yolo: ${until} is in the past` };
  return { error: `agentkit yolo: ${until} is more than ${YOLO_MAX_DAYS} days away` };
}

// Sets the repository variable pr-policy reads. Uses your own token: the agent's app has no access to variables.
export async function yolo(dir: string, arg?: string): Promise<number> {
  let until: string | null = null;
  if (arg !== undefined && arg !== 'off') {
    const parsed = yoloUntil(arg);
    if ('error' in parsed) {
      console.error(parsed.error);
      return 1;
    }
    until = parsed.until;
  }
  const repo = await detectRepo(dir);
  const gh = client(await userToken());
  const path = `/repos/${repo.owner}/${repo.name}/actions/variables`;
  const current = await gh.request<{ value?: string }>('GET', `${path}/${YOLO_VAR}`, undefined, { allow: [404] });
  const value = current.status === 200 ? (current.data?.value ?? null) : null;

  if (arg === undefined) {
    console.log(`${repo.owner}/${repo.name}: ${yoloState(value).reason}`);
    return 0;
  }
  if (arg === 'off') {
    if (value !== null) await gh.request('DELETE', `${path}/${YOLO_VAR}`);
    console.log(`${repo.owner}/${repo.name}: yolo is off; high-risk PRs wait for your approval`);
    return 0;
  }
  if (value === null) await gh.request('POST', path, { name: YOLO_VAR, value: until });
  else await gh.request('PATCH', `${path}/${YOLO_VAR}`, { name: YOLO_VAR, value: until });
  console.log(
    `${repo.owner}/${repo.name}: yolo is on until ${until}; high-risk PRs merge when checks pass unless they touch protected paths. Open PRs pick it up on their next pr-policy run.`,
  );
  return 0;
}
