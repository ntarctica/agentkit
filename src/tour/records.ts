// The project's recorded history for the tour page: hard-problems entries, merged PRs with their changed
// files and review records, and the links between them and the system map's parts.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { matchesAny } from '../arch/glob.ts';
import type { ApiResponse, Client } from '../github/api.ts';
import { apiBase, GitHubError, listAll } from '../github/api.ts';
import { detectRepo } from '../github/index.ts';
import type { ReviewRecord } from '../github/policy.ts';
import { parseReviewRecord } from '../github/policy.ts';

const execFileP = promisify(execFile);

export interface HardProblem {
  number: number;
  title: string;
  status: string;
  prs: number[];
  problem?: string;
  approach?: string;
  solution?: string;
  tradeoff?: string;
  body: string;
  parts: string[];
}

export interface Narrative {
  title: string;
  body: string;
}

export interface PrRecord {
  number: number;
  title: string;
  url: string;
  mergedAt: string;
  summary: string;
  tradeoffs: string[];
  files: string[];
  parts: string[];
  review: ReviewRecord | null;
}

export interface Debate {
  pr: number;
  id: string;
  severity: string;
  claim: string;
  file: string;
  outcome: string;
  parts: string[];
}

interface MapParts {
  parts: Array<{ id: string; paths?: string[] }>;
}

const FIELDS = ['problem', 'approach', 'solution', 'tradeoff'] as const;

// Splits at `## ` headings; text before the first heading is dropped.
function sections(markdown: string): Array<{ title: string; body: string }> {
  const out: Array<{ title: string; lines: string[] }> = [];
  let fence = false;
  for (const line of markdown.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const h = !fence && /^## +(.+?)\s*$/.exec(line);
    if (h) out.push({ title: h[1], lines: [] });
    else out.at(-1)?.lines.push(line);
  }
  return out.map((s) => ({ title: s.title, body: s.lines.join('\n').trim() }));
}

export function parseHardProblems(markdown: string): { problems: HardProblem[]; narratives: Narrative[] } {
  const problems: HardProblem[] = [];
  const narratives: Narrative[] = [];
  for (const s of sections(markdown)) {
    const n = /^(\d+)\.\s+(.+)$/.exec(s.title);
    if (!n) {
      narratives.push({ title: s.title, body: s.body });
      continue;
    }
    const p: HardProblem = { number: Number(n[1]), title: n[2], status: '', prs: [], body: s.body, parts: [] };
    let current: (typeof FIELDS)[number] | null = null;
    for (const line of s.body.split('\n')) {
      const st = /^Status:\s*(.*)$/.exec(line);
      if (st && !p.status) {
        p.status = /[A-Za-z]+/.exec(st[1])?.[0].toLowerCase() ?? '';
        p.prs = [...new Set([...st[1].matchAll(/#(\d+)/g)].map((m) => Number(m[1])))];
        current = null;
        continue;
      }
      const b = /^- ([A-Za-z]+):\s*(.*)$/.exec(line);
      if (b) {
        const key = b[1].toLowerCase() as (typeof FIELDS)[number];
        current = FIELDS.includes(key) ? key : null;
        if (current && p[current] === undefined) p[current] = b[2].trim();
        else current = null;
      } else if (current && /^\s+\S/.test(line)) p[current] = `${p[current]} ${line.trim()}`;
      else current = null;
    }
    problems.push(p);
  }
  return { problems, narratives };
}

export function partsFor(files: string[], map: MapParts): string[] {
  return map.parts
    .filter((p) => p.paths?.length && files.some((f) => matchesAny(f, p.paths ?? [])))
    .map((p) => p.id)
    .sort();
}

function prSummary(body: string): string {
  const s = sections(body).find((x) => /^summary$/i.test(x.title));
  if (!s) return '';
  const cut = s.body.search(/^Tradeoffs:/m);
  return (cut < 0 ? s.body : s.body.slice(0, cut)).trim();
}

function prTradeoffs(body: string): string[] {
  const lines = body.split('\n');
  const start = lines.findIndex((l) => /^Tradeoffs:\s*$/.test(l) || /^#{1,6}\s+Tradeoffs\s*$/i.test(l));
  if (start < 0) return [];
  const out: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,6}\s/.test(line)) break;
    if (!line.trim()) {
      if (out.length) break;
      continue;
    }
    const b = /^\s*[-*]\s+(.*)$/.exec(line);
    if (!b) break;
    out.push(b[1].trim());
  }
  return out;
}

async function token(): Promise<string | null> {
  const env = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
  if (env) return env;
  try {
    const { stdout } = await execFileP('gh', ['auth', 'token']);
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

// Read-only client with a 10s limit per request.
function timedClient(tok: string): Client {
  const headers = {
    authorization: `Bearer ${tok}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'agentkit',
  };
  return {
    async request<T>(method: string, path: string): Promise<ApiResponse<T>> {
      const res = await fetch(`${apiBase()}${path}`, { method, headers, signal: AbortSignal.timeout(10_000) });
      const text = await res.text();
      if (!res.ok) throw new GitHubError(res.status, `GitHub ${method} ${path}: HTTP ${res.status}`);
      return { status: res.status, data: JSON.parse(text) as T };
    },
    async graphql() {
      throw new Error('graphql is not used for records');
    },
  };
}

interface ApiPull {
  number: number;
  title: string;
  body: string | null;
  merged_at: string | null;
  html_url: string;
}

export async function fetchPrs(dir: string, map: MapParts): Promise<PrRecord[] | null> {
  try {
    const repo = await detectRepo(dir);
    const tok = await token();
    if (!tok) return null;
    const c = timedClient(tok);
    const base = `/repos/${repo.owner}/${repo.name}`;
    const pulls = (await listAll<ApiPull>(c, `${base}/pulls?state=closed&sort=updated&direction=desc`))
      .filter((p) => p.merged_at)
      .slice(0, 100)
      .sort((a, b) => a.number - b.number);
    const out: PrRecord[] = [];
    for (const p of pulls) {
      const files = (await listAll<{ filename: string }>(c, `${base}/pulls/${p.number}/files`)).map((f) => f.filename);
      const body = p.body ?? '';
      out.push({
        number: p.number,
        title: p.title,
        url: p.html_url,
        mergedAt: p.merged_at ?? '',
        summary: prSummary(body),
        tradeoffs: prTradeoffs(body),
        files,
        parts: partsFor(files, map),
        review: parseReviewRecord(body).record,
      });
    }
    return out;
  } catch {
    return null;
  }
}

export function debatesFrom(prs: PrRecord[], map: MapParts): Debate[] {
  const out: Debate[] = [];
  for (const pr of [...prs].sort((a, b) => a.number - b.number)) {
    for (const f of pr.review?.findings ?? []) {
      const r = f.resolution;
      const outcome =
        r?.kind === 'fixed'
          ? `fixed in ${r.commit}${f.recheck ? `, recheck ${f.recheck}` : ''}`
          : r?.kind === 'dismissed'
            ? `dismissed: ${r.reason}`
            : 'open';
      out.push({ pr: pr.number, id: f.id, severity: f.severity, claim: f.claim, file: f.file, outcome, parts: partsFor([f.file], map) });
    }
  }
  return out;
}

// PrRecord.parts is already partsFor over that PR's files, so the union needs no map.
export function linkHardProblems(problems: HardProblem[], prs: PrRecord[] | null): HardProblem[] {
  return problems.map((p) => {
    const cited = (prs ?? []).filter((r) => p.prs.includes(r.number));
    return { ...p, parts: [...new Set(cited.flatMap((r) => r.parts))].sort() };
  });
}
