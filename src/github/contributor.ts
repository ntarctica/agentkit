// Contributor context: in an established repository, a PR by a person who is new or returning needs an owner's
// approval and a catch-up, even in yolo mode. contributorRule() is pure; contributorFacts() reads the history.
import type { Client } from './api.ts';
import { client, userToken } from './api.ts';
import type { PolicyInput, PrConfig } from './policy.ts';
import { evaluate, riskTier } from './policy.ts';

export const ESTABLISHED_PRS = 50; // merged PRs from which a repository counts as established
export const NEW_BELOW = 3; // a person with fewer merged PRs here is new
export const AWAY_DAYS = 90; // a person whose latest merged PR is older than this is returning
const DAY_MS = 86_400_000;

export interface PersonFacts {
  merged: number; // PRs they authored, plus bot-authored PRs assigned to them
  lastMergedAt: string | null; // latest mergedAt within the last AWAY_DAYS + 2 days; null if none
}

export interface ContributorFacts {
  repoOwner: string;
  repoOwnerType?: string; // 'Organization' or 'User'; unknown counts as a personal repository
  mergedPrs: number;
  people: Record<string, PersonFacts>;
}

export interface ContributorVerdict {
  reason: string; // names each flagged person and why
  canApprove: (login: string) => boolean;
  approvalFailure: string;
  catchUpFailure: string;
}

const lower = (s: string) => s.toLowerCase();

// A bot by its [bot] suffix, or by the API's user type (`bots`): GitHub reports some bots, like Copilot, without the suffix.
const isBot = (login: string, bots: string[] = []) => login.endsWith('[bot]') || bots.some((b) => lower(b) === lower(login));

// The PR author; for a PR by any bot (the configured one, Dependabot, ...), its assignees who are people. Empty means unknown.
export function contributorsOf(
  author: string | undefined,
  assignees: string[] | undefined,
  botLogin: string,
  bots: string[] = [],
): string[] {
  if (author && !isBot(author, bots) && lower(author) !== lower(botLogin)) return [author];
  return (assignees ?? []).filter((a) => !isBot(a, bots));
}

// User logins named in pr.json owners ("@login"; "@org/team" entries are teams).
function ownerUsers(owners: string[] | undefined): { users: string[]; teamsOnly: boolean } {
  const entries = (owners ?? []).map((o) => o.trim().replace(/^@/, '')).filter(Boolean);
  const users = entries.filter((e) => !e.includes('/'));
  return { users, teamsOnly: entries.length > 0 && users.length === 0 };
}

function standing(p: PersonFacts | undefined, now: Date): string | null {
  const merged = p?.merged ?? 0;
  if (merged < NEW_BELOW) return `new here (${merged} merged PRs, fewer than ${NEW_BELOW})`;
  const last = p?.lastMergedAt ? Date.parse(p.lastMergedAt) : Number.NaN;
  if (Number.isNaN(last)) return `returning (no merged PR in the last ${AWAY_DAYS} days)`;
  const days = (now.getTime() - last) / DAY_MS;
  if (days > AWAY_DAYS) return `returning (latest merged PR ${Math.floor(days)} days ago, more than ${AWAY_DAYS})`;
  return null;
}

// Null when the rule does not apply: no facts, a repository that is not established, or only active people and owners.
export function contributorRule(input: PolicyInput): ContributorVerdict | null {
  const facts = input.contributors;
  if (!facts || facts.mergedPrs < ESTABLISHED_PRS) return null;
  const now = input.now ?? new Date();
  const { users, teamsOnly } = ownerUsers(input.config.owners);
  // No user to name as approver: team membership cannot be read with the workflow token, and an organization
  // repository has no single owner. Any person other than the contributor then approves.
  const anyPerson = teamsOnly || (!users.length && facts.repoOwnerType === 'Organization');
  const owners = new Set((users.length ? users : [facts.repoOwner]).map(lower));
  const people = contributorsOf(input.author, input.assignees, input.botLogin, input.bots);
  const byLogin = new Map(Object.entries(facts.people).map(([k, v]) => [lower(k), v]));
  const flagged = people.length
    ? people
        .filter((p) => !owners.has(lower(p)))
        .map((p) => [p, standing(byLogin.get(lower(p)), now)] as const)
        .filter((x): x is readonly [string, string] => x[1] !== null)
        .map(([p, why]) => `@${p} is ${why}`)
    : ['the contributor is unknown (bot PR with no assignee); treated as new'];
  if (!flagged.length) return null;

  const excluded = new Set([...people, input.botLogin, input.author ?? ''].filter(Boolean).map(lower));
  const who = people.length ? people.map((p) => `@${p}`).join(', ') : 'the contributor';
  const approvers = anyPerson ? 'a person' : `an owner (${[...owners].map((o) => `@${o}`).join(', ')})`;
  // Unknown contributor and any person may approve: the approver could be the contributor, so no approval counts.
  const blind = anyPerson && !people.length;
  return {
    reason: `contributor: ${flagged.join('; ')}`,
    canApprove: (login) => !blind && !excluded.has(lower(login)) && (anyPerson || owners.has(lower(login))),
    approvalFailure: blind
      ? `contributor: ${flagged.join('; ')}; no approval counts until the PR is assigned to the person who asked for it`
      : `contributor: ${flagged.join('; ')}; needs an approving review from ${approvers} other than ${who}, even in yolo mode`,
    catchUpFailure: `description: "## Brief and design" needs a "Catch-up:" line for ${who}: what changed in the touched code since their last merged PR, the decisions and hard problems that apply`,
  };
}

// ---- gathering ----

function count(v: unknown, what: string): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw new Error(`contributor: GitHub search returned no count for ${what}`);
  return v;
}

// Letters, digits, hyphens and underscores (Enterprise Managed Users are name_shortcode). No spaces, quotes or
// colons: a login goes into a search query string, where those would add qualifiers.
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
const search = (v: string, first: number) =>
  `search(query: $${v}, type: ISSUE, first: ${first}) { issueCount nodes { ... on PullRequest { mergedAt } } }`;

// Merged PRs in the repository from one REST search. Only for an established repository, one GraphQL query: per
// person the count and recent mergedAt of the PRs they authored and of bot PRs assigned to them. REST first keeps
// the common case (a young repository) to one cheap request. Throws when GitHub cannot answer, so callers fail closed.
export async function contributorFacts(
  gh: Client,
  owner: string,
  name: string,
  logins: string[],
  botLogin: string,
  now: Date = new Date(),
): Promise<ContributorFacts> {
  const base = `repo:${owner}/${name} is:pr is:merged`;
  // Two days of slack: search dates are whole UTC days; contributorRule compares exact times.
  const since = new Date(now.getTime() - (AWAY_DAYS + 2) * DAY_MS).toISOString().slice(0, 10);
  const app = botLogin.endsWith('[bot]') ? `app/${botLogin.slice(0, -'[bot]'.length)}` : '';
  const { data: total } = await gh.request<{ total_count?: unknown; incomplete_results?: unknown }>(
    'GET',
    `/search/issues?q=${encodeURIComponent(base)}&per_page=1`,
  );
  if (total?.incomplete_results !== false) throw new Error('contributor: GitHub search results are incomplete');
  const facts: ContributorFacts = { repoOwner: owner, mergedPrs: count(total.total_count, 'total_count'), people: {} };
  const people = [...new Set(logins)];
  if (facts.mergedPrs < ESTABLISHED_PRS || !people.length) return facts;
  const searches: Array<{ key: string; q: string; first: number }> = [];
  people.forEach((login, i) => {
    if (!LOGIN.test(login)) throw new Error(`contributor: unexpected login "${login}"`);
    const kinds = [`author:${login}`, ...(app ? [`author:${app} assignee:${login}`] : [])];
    kinds.forEach((who, j) => {
      searches.push({ key: `p${i}_${j}_all`, q: `${base} ${who}`, first: 1 });
      searches.push({ key: `p${i}_${j}_recent`, q: `${base} ${who} merged:>=${since}`, first: 100 });
    });
  });
  const vars = Object.fromEntries(searches.map((s) => [`q_${s.key}`, s.q]));
  const query = `query(${searches.map((s) => `$q_${s.key}: String!`).join(', ')}) { ${searches
    .map((s) => `${s.key}: ${search(`q_${s.key}`, s.first)}`)
    .join(' ')} }`;
  type Result = { issueCount: number; nodes: Array<{ mergedAt?: string | null }> };
  const data = await gh.graphql<Record<string, Result | undefined>>(query, vars);
  const get = (key: string): Result => {
    const r = data?.[key];
    count(r?.issueCount, key);
    if (!Array.isArray(r?.nodes)) throw new Error(`contributor: GitHub search returned no nodes for ${key}`);
    return r;
  };
  people.forEach((login, i) => {
    let merged = 0;
    let last: string | null = null;
    for (let j = 0; j < (app ? 2 : 1); j++) {
      const all = get(`p${i}_${j}_all`).issueCount;
      const recent = get(`p${i}_${j}_recent`);
      // The recent window is a subset of all merged PRs; anything else means the counts cannot be trusted.
      if (recent.issueCount > all) throw new Error(`contributor: GitHub search counts disagree for @${login}`);
      merged += all;
      for (const n of recent.nodes) {
        if (!n?.mergedAt) continue;
        if (Number.isNaN(Date.parse(n.mergedAt))) throw new Error(`contributor: unreadable mergedAt "${n.mergedAt}"`);
        if (!last || Date.parse(n.mergedAt) > Date.parse(last)) last = n.mergedAt;
      }
    }
    facts.people[login] = { merged, lastMergedAt: last };
  });
  return facts;
}

// Records the person who asked for the PR as its assignee: the login behind their own gh token. Catches
// mistakes, not deliberate misuse. Returns the login, or null after a warning.
export async function assignRequester(gh: Client, owner: string, name: string, n: number): Promise<string | null> {
  try {
    const { data } = await client(await userToken()).request<{ login?: string }>('GET', '/user');
    const login = data?.login;
    if (!login) throw new Error('GitHub returned no login for your token');
    const { data: issue } = await gh.request<{ assignees?: Array<{ login?: string }> }>(
      'POST',
      `/repos/${owner}/${name}/issues/${n}/assignees`,
      { assignees: [login] },
    );
    // GitHub drops assignees it cannot assign (no access) without an error status.
    if (!(issue?.assignees ?? []).some((a) => a?.login && lower(a.login) === lower(login)))
      throw new Error(`GitHub did not assign @${login}`);
    return login;
  } catch (e) {
    console.error(
      `agentkit: warning: could not assign you to #${n} (${(e as Error).message}); pr-policy treats its contributor as unknown`,
    );
    return null;
  }
}

type ApiUser = { login: string; type?: string };

// The people fields of a pull from the REST API (GET or POST /pulls).
export interface ApiPullPeople {
  user?: ApiUser;
  assignees?: ApiUser[];
  base?: { repo?: { owner?: { type?: string } } };
}

export function pullPeople(pr: ApiPullPeople) {
  return {
    author: pr.user?.login,
    assignees: (pr.assignees ?? []).map((a) => a.login),
    bots: [pr.user, ...(pr.assignees ?? [])].filter((u): u is ApiUser => u?.type === 'Bot').map((u) => u.login),
    repoOwnerType: pr.base?.repo?.owner?.type,
  };
}

// Policy facts plus the contributor history of the PR's contributors.
export async function withContributors<
  T extends { author?: string; assignees?: string[]; botLogin: string; bots?: string[]; repoOwnerType?: string },
>(gh: Client, owner: string, name: string, facts: T): Promise<T & { contributors: ContributorFacts }> {
  const logins = contributorsOf(facts.author, facts.assignees, facts.botLogin, facts.bots);
  // A project may not name its bot in pr.json; the bot that opened this PR is then the one whose PRs count.
  const bot = facts.botLogin || (facts.author?.endsWith('[bot]') ? facts.author : '');
  const contributors = await contributorFacts(gh, owner, name, logins, bot);
  return { ...facts, contributors: { ...contributors, repoOwnerType: facts.repoOwnerType } };
}

// `pr create`: the label comes from the diff alone (riskTier), because a label outlives its cause. Whether to
// enable auto-merge is pr-policy's verdict for the PR as opened, with the requester assigned; an unreadable
// history never enables it.
export async function prCreateVerdict(
  gh: Client,
  owner: string,
  name: string,
  pr: ApiPullPeople & { number: number },
  input: { title: string; body: string; files: PolicyInput['files']; botLogin: string; config: PrConfig; deps?: PolicyInput['deps'] },
) {
  const label = riskTier({ ...input, labels: [] }).tier;
  const assignee = await assignRequester(gh, owner, name, pr.number);
  const people = { ...pullPeople(pr), assignees: assignee ? [assignee] : [] };
  const facts = { ...input, labels: [], reviews: [], ...people, author: people.author ?? input.botLogin };
  try {
    const { tier, reasons } = evaluate(await withContributors(gh, owner, name, facts));
    return { label, tier, reasons };
  } catch (e) {
    return { label, tier: 'high' as const, reasons: [`contributor history unreadable: ${(e as Error).message}`] };
  }
}
