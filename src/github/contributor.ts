// Contributor context: in an established repository, a PR by a person who is new or returning needs an owner's
// approval and a catch-up, even in yolo mode. contributorRule() is pure; contributorFacts() reads the history.
import type { Client } from './api.ts';
import { client, userToken } from './api.ts';
import type { PolicyInput } from './policy.ts';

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

const isBot = (login: string) => login.endsWith('[bot]');

// The PR author; for a PR by any bot (the configured one, Dependabot, ...), its assignees who are people. Empty means unknown.
export function contributorsOf(author: string | undefined, assignees: string[] | undefined, botLogin: string): string[] {
  if (author && !isBot(author) && lower(author) !== lower(botLogin)) return [author];
  return (assignees ?? []).filter((a) => !isBot(a));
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
  const owners = new Set((users.length ? users : [facts.repoOwner]).map(lower));
  const people = contributorsOf(input.author, input.assignees, input.botLogin);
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
  const approvers = teamsOnly ? 'a person' : `an owner (${[...owners].map((o) => `@${o}`).join(', ')})`;
  return {
    reason: `contributor: ${flagged.join('; ')}`,
    canApprove: (login) => !excluded.has(lower(login)) && (teamsOnly || owners.has(lower(login))),
    approvalFailure: `contributor: ${flagged.join('; ')}; needs an approving review from ${approvers} other than ${who}, even in yolo mode`,
    catchUpFailure: `description: "## Brief and design" needs a "Catch-up:" line for ${who}: what changed in the touched code since their last merged PR, the decisions and hard problems that apply`,
  };
}

// ---- gathering ----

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
  const { data: total } = await gh.request<{ total_count?: unknown }>('GET', `/search/issues?q=${encodeURIComponent(base)}&per_page=1`);
  if (typeof total?.total_count !== 'number') throw new Error('contributor: GitHub search returned no total_count');
  const facts: ContributorFacts = { repoOwner: owner, mergedPrs: total.total_count, people: {} };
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
    if (!r || typeof r.issueCount !== 'number') throw new Error(`contributor: GitHub search returned no ${key}`);
    return r;
  };
  people.forEach((login, i) => {
    let merged = 0;
    let last: string | null = null;
    for (let j = 0; j < (app ? 2 : 1); j++) {
      merged += get(`p${i}_${j}_all`).issueCount;
      for (const n of get(`p${i}_${j}_recent`).nodes ?? []) if (n?.mergedAt && (!last || n.mergedAt > last)) last = n.mergedAt;
    }
    facts.people[login] = { merged, lastMergedAt: last };
  });
  return facts;
}

// Records the person who asked for the PR as its assignee: the login behind their own gh token. Catches
// mistakes, not deliberate misuse. Returns the login, or null after a warning.
export async function assignRequester(gh: Client, owner: string, name: string, n: number): Promise<string | null> {
  try {
    const { data } = await client(await userToken()).request<{ login: string }>('GET', '/user');
    await gh.request('POST', `/repos/${owner}/${name}/issues/${n}/assignees`, { assignees: [data.login] });
    return data.login;
  } catch (e) {
    console.error(
      `agentkit: warning: could not assign you to #${n} (${(e as Error).message}); pr-policy treats its contributor as unknown`,
    );
    return null;
  }
}

// Policy facts plus the contributor history of the PR's contributors.
export async function withContributors<T extends { author?: string; assignees?: string[]; botLogin: string }>(
  gh: Client,
  owner: string,
  name: string,
  facts: T,
): Promise<T & { contributors: ContributorFacts }> {
  const logins = contributorsOf(facts.author, facts.assignees, facts.botLogin);
  // A project may not name its bot in pr.json; the bot that opened this PR is then the one whose PRs count.
  const bot = facts.botLogin || (facts.author && isBot(facts.author) ? facts.author : '');
  return { ...facts, contributors: await contributorFacts(gh, owner, name, logins, bot) };
}
