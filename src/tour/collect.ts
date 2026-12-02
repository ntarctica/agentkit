// Gathers everything the tour page shows: the map, the project's records and the harness facts.
import { execFile } from 'node:child_process';
import { readdir, readFile, realpath } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { matchesAny } from '../arch/glob.ts';
import { diff, history, MAP_PATH, PROPOSED_PATH, validate } from '../arch/index.ts';
import { detectRepo, loadConfig } from '../github/index.ts';
import { ALWAYS_HIGH, YOLO_PROTECTED } from '../github/policy.ts';
import type { ArchDiff, ArchitectureMap } from '../types.ts';
import { type Layout, layout } from './layout.ts';
import {
  type Debate,
  debatesFrom,
  fetchPrs,
  type HardProblem,
  linkHardProblems,
  type Narrative,
  type PrRecord,
  parseHardProblems,
} from './records.ts';

const execFileP = promisify(execFile);
const WORKFLOW = ['brief', 'architecture', 'acceptance', 'execute', 'ship'];

export interface TourPart {
  id: string;
  name: string;
  kind: string;
  summary: string;
  tech?: string;
  group?: string;
  paths: string[];
  evidence: Array<{ path: string; lines?: [number, number]; note?: string }>;
  entry: Array<{ path: string; lines?: [number, number]; note?: string }>;
  testFiles: string[];
  risk: 'high' | 'low';
  change?: 'added' | 'removed' | 'changed';
}

export interface Harness {
  verbs: Array<{ name: string; contract: string; stub: boolean }>;
  workflow: Array<{ name: string; summary: string }>;
  protected: string[];
  implementers: Array<{ name: string; model: string; description: string }>;
  risk: { high: string[]; maxLowLines: number; maxLowFiles: number };
}

// biome-ignore lint/suspicious/noExplicitAny: the page data is serialised as is
export type TourData = Record<string, any> & { layout: { system: Layout; parts: Layout } };

export interface Collected {
  data?: TourData;
  errors: string[];
}

// Reads a project file; refuses one whose real path is outside the project root (symlink or `..`).
async function read(dir: string, rel: string): Promise<string | null> {
  const file = join(dir, rel);
  try {
    const [real, base] = await Promise.all([realpath(file), realpath(dir)]);
    if (real !== base && !real.startsWith(base + sep)) {
      console.error(`agentkit: not reading ${rel}: resolves outside the project`);
      return null;
    }
  } catch {
    return null;
  }
  return readFile(file, 'utf8').catch(() => null);
}

async function trackedFiles(dir: string): Promise<string[]> {
  try {
    const { stdout } = await execFileP('git', ['-C', dir, 'ls-files', '--cached', '--others', '--exclude-standard'], {
      maxBuffer: 64 * 1024 * 1024,
    });
    return stdout.split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

export function frontmatter(text: string): Record<string, string> {
  const m = /^---\n([\s\S]*?)\n---/.exec(text);
  const out: Record<string, string> = {};
  for (const line of (m?.[1] ?? '').split('\n')) {
    const kv = /^([A-Za-z-]+):\s*(.*)$/.exec(line);
    if (kv) out[kv[1]] = kv[2].trim();
  }
  return out;
}

async function harness(dir: string): Promise<Harness> {
  const agents = (await read(dir, 'AGENTS.md')) ?? '';
  const verbs: Harness['verbs'] = [];
  for (const line of agents.split('\n')) {
    const m = /^\|\s*`verbs\/(\w+)`\s*\|\s*(.*?)\s*\|\s*$/.exec(line);
    if (!m) continue;
    const body = (await read(dir, `verbs/${m[1]}`)) ?? '';
    verbs.push({ name: m[1], contract: m[2], stub: body.includes('agentkit: unimplemented') });
  }
  const workflow: Harness['workflow'] = [];
  for (const name of WORKFLOW) {
    const text = await read(dir, `.agentkit/workflows/${name}.md`);
    workflow.push({ name, summary: text ? (frontmatter(text).description ?? '') : '' });
  }
  const implementers: Harness['implementers'] = [];
  const names = (await readdir(join(dir, '.claude/agents')).catch(() => [])).filter((n) => n.endsWith('.md')).sort();
  for (const n of names) {
    const fm = frontmatter((await read(dir, `.claude/agents/${n}`)) ?? '');
    implementers.push({ name: fm.name ?? n.replace(/\.md$/, ''), model: fm.model ?? '', description: fm.description ?? '' });
  }
  const cfg = await loadConfig(dir);
  const protectedPaths = [...new Set([...YOLO_PROTECTED, ...ALWAYS_HIGH, ...(cfg.yolo?.keep ?? [])])];
  return { verbs, workflow, protected: protectedPaths, implementers, risk: cfg.risk };
}

async function headSha(dir: string): Promise<string | null> {
  try {
    return (await execFileP('git', ['-C', dir, 'rev-parse', 'HEAD'])).stdout.trim() || null;
  } catch {
    return null;
  }
}

async function repoInfo(dir: string): Promise<{ owner: string; name: string } | null> {
  try {
    const r = await detectRepo(dir);
    return r.githubRemote ? { owner: r.owner, name: r.name } : null;
  } catch {
    return null;
  }
}

// The proposed map's parts and links plus those only the current map has, so a diagram can show removals.
function unionMap(cur: ArchitectureMap, prop: ArchitectureMap): ArchitectureMap {
  const ids = (l: Array<{ id: string }>) => new Set(l.map((x) => x.id));
  const parts = ids(prop.parts);
  const links = ids(prop.links);
  const groups = ids(prop.groups ?? []);
  return {
    ...prop,
    groups: [...(prop.groups ?? []), ...(cur.groups ?? []).filter((g) => !groups.has(g.id))],
    parts: [...prop.parts, ...cur.parts.filter((p) => !parts.has(p.id))],
    links: [...prop.links, ...cur.links.filter((l) => !links.has(l.id))],
  };
}

export async function collect(dir: string, opts: { proposed?: boolean } = {}): Promise<Collected> {
  const root = resolve(dir);
  const curText = await read(root, MAP_PATH);
  if (curText === null) return { errors: ['no .agentkit/architecture.json; run the map workflow'] };
  const load = (text: string, rel: string): { map: ArchitectureMap | null; errors: string[] } => {
    try {
      const v = validate(JSON.parse(text));
      return { map: v.map, errors: v.errors.map((e) => `${rel}: ${e}`) };
    } catch (e) {
      return { map: null, errors: [`${rel}: invalid JSON: ${(e as Error).message}`] };
    }
  };
  const cur = load(curText, MAP_PATH);
  if (!cur.map) return { errors: cur.errors };
  let map = cur.map;
  let change: ArchDiff | null = null;
  const marks = new Map<string, 'added' | 'removed' | 'changed'>();
  let groupMarks = new Map<string, 'added' | 'removed'>();
  if (opts.proposed) {
    const propText = await read(root, PROPOSED_PATH);
    if (propText === null) return { errors: ['no .agentkit/architecture.proposed.json; nothing to render with --proposed'] };
    const prop = load(propText, PROPOSED_PATH);
    if (!prop.map) return { errors: prop.errors };
    change = diff(cur.map, prop.map);
    for (const k of ['added', 'removed', 'changed'] as const) for (const id of change.parts[k]) marks.set(id, k);
    const was = new Set((cur.map.groups ?? []).map((g) => g.id));
    const is = new Set((prop.map.groups ?? []).map((g) => g.id));
    groupMarks = new Map([
      ...[...is].filter((g) => !was.has(g)).map((g) => [g, 'added'] as const),
      ...[...was].filter((g) => !is.has(g)).map((g) => [g, 'removed'] as const),
    ]);
    map = { ...unionMap(cur.map, prop.map) };
    // Stories, decisions and flows describe what is being proposed.
  }

  const files = await trackedFiles(root);
  const cfg = await loadConfig(root);
  const high = [...cfg.risk.high, ...YOLO_PROTECTED, ...ALWAYS_HIGH, ...(cfg.yolo?.keep ?? [])];
  const parts: TourPart[] = map.parts.map((p) => {
    const mine = p.paths?.length ? files.filter((f) => matchesAny(f, p.paths ?? [])) : [];
    return {
      id: p.id,
      name: p.name,
      kind: p.kind,
      summary: p.summary,
      tech: p.tech,
      group: p.group,
      paths: p.paths ?? [],
      evidence: p.evidence ?? [],
      entry: p.entry ?? [],
      testFiles: p.tests?.length ? files.filter((f) => matchesAny(f, p.tests ?? [])).sort() : [],
      risk: mine.some((f) => matchesAny(f, high)) ? 'high' : 'low',
      ...(marks.has(p.id) ? { change: marks.get(p.id) } : {}),
    };
  });

  const hpText = await read(root, map.sources?.hardProblems ?? 'docs/hard-problems.md');
  const parsed: { problems: HardProblem[]; narratives: Narrative[] } = hpText
    ? parseHardProblems(hpText)
    : { problems: [], narratives: [] };
  const prs: PrRecord[] | null = await fetchPrs(root, map);
  let prsNote = '';
  if (prs === null) {
    prsNote = (await repoInfo(root)) ? 'no GitHub token, or GitHub was unreachable' : 'no GitHub repository for this project';
  }
  const debates: Debate[] = prs ? debatesFrom(prs, map) : [];
  const hist = (await history(root)).map((h) => ({ sha: h.sha, date: h.date, subject: h.subject, decisions: h.decisions, diff: h.diff }));

  const [system, partsLayout] = await Promise.all([layout(map, 'system'), layout(map, 'parts')]);
  const repo = await repoInfo(root);
  const data: TourData = {
    name: map.name,
    summary: map.summary,
    groups: map.groups ?? [],
    groupChanges: Object.fromEntries(groupMarks),
    parts,
    links: map.links,
    flows: map.flows,
    decisions: map.decisions ?? [],
    stories: map.stories ?? [],
    hardProblems: linkHardProblems(parsed.problems, prs),
    narratives: parsed.narratives,
    prs,
    prsNote,
    debates,
    history: hist,
    harness: await harness(root),
    repo,
    head: await headSha(root),
    layout: { system, parts: partsLayout },
  };
  if (change) data.diff = change;
  return { data, errors: [] };
}
