// Project system maps: validation, version diffs, drift against project files, timeline from git history,
// and per-part detail. The map is project-owned `.agentkit/architecture.json`; a proposal from the
// architecture workflow step sits beside it as `.agentkit/architecture.proposed.json` until approved.
import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { subprocessEnv } from '../eval/agents.ts';
import type { ArchApi, ArchDiff, ArchDiffSet, ArchDrift, ArchitectureMap, ArchSummary, ArchTimelineEntry, ArchView } from '../types.ts';
import { LINK_KINDS, PART_KINDS } from '../types.ts';
import { matchesAny } from './glob.ts';

const execFileP = promisify(execFile);
export const MAP_PATH = '.agentkit/architecture.json';
export const PROPOSED_PATH = '.agentkit/architecture.proposed.json';
const LOCK_PATH = '.agentkit/lock.json';
const ID = /^[a-z][a-z0-9-]*$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ARC_FIELDS = ['context', 'tension', 'options', 'decision', 'debate', 'outcome', 'open'] as const;

async function git(dir: string, args: string[]): Promise<string> {
  const { stdout } = await execFileP('git', ['-C', dir, ...args], { env: subprocessEnv(), maxBuffer: 64 * 1024 * 1024 });
  return stdout;
}

// ---- validation ----

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
// A repo-relative path: not absolute, no `..` segment, no backslash.
const unsafePath = (p: string): boolean => p.startsWith('/') || p.includes('\\') || p.split('/').includes('..');
const isHttpUrl = (v: string): boolean => {
  try {
    const p = new URL(v).protocol;
    return p === 'http:' || p === 'https:';
  } catch {
    return false;
  }
};
const isStrList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

export const validate: ArchApi['validate'] = (value) => {
  const errors: string[] = [];
  if (!isObj(value)) return { map: null, errors: ['map: expected an object'] };
  if (value.version !== 1) errors.push('version: expected 1');
  for (const k of ['name', 'summary']) if (!isStr(value[k])) errors.push(`${k}: required string`);
  if (value.ignore !== undefined && !isStrList(value.ignore)) errors.push('ignore: expected an array of globs');

  const list = (key: string): Obj[] => {
    const v = value[key];
    if (!Array.isArray(v)) {
      errors.push(`${key}: expected an array`);
      return [];
    }
    return v.map((x, i) => {
      if (!isObj(x)) {
        errors.push(`${key}[${i}]: expected an object`);
        return {};
      }
      return x;
    });
  };
  const ids = (key: string, items: Obj[]): Set<string> => {
    const seen = new Set<string>();
    items.forEach((x, i) => {
      if (!isStr(x.id) || !ID.test(x.id)) errors.push(`${key}[${i}].id: expected lowercase letters, digits and hyphens`);
      else if (seen.has(x.id)) errors.push(`${key}[${i}].id: duplicate id "${x.id}"`);
      else seen.add(x.id);
      for (const f of key === 'flows' ? ['name'] : ['name', 'summary']) {
        if (key === 'links' && f === 'name') continue;
        if (!isStr(x[f])) errors.push(`${key}[${i}].${f}: required string`);
      }
    });
    return seen;
  };

  const evidence = (loc: string, e: unknown): void => {
    if (!isObj(e)) {
      errors.push(`${loc}: expected an object`);
      return;
    }
    if (!isStr(e.path)) errors.push(`${loc}.path: required string`);
    else if (unsafePath(e.path)) errors.push(`${loc}.path: expected a repo-relative path without ".." or backslashes`);
    const l = e.lines;
    if (l !== undefined && !(Array.isArray(l) && l.length === 2 && l.every((n) => Number.isInteger(n) && n > 0) && l[0] <= l[1])) {
      errors.push(`${loc}.lines: expected [start, end] line numbers`);
    }
    if (e.note !== undefined && typeof e.note !== 'string') errors.push(`${loc}.note: expected a string`);
  };
  const evidenceList = (loc: string, v: unknown, required = false): void => {
    if (!Array.isArray(v)) {
      errors.push(`${loc}: expected an array of evidence`);
      return;
    }
    if (required && v.length === 0) errors.push(`${loc}: at least one required`);
    v.forEach((e, i) => {
      evidence(`${loc}[${i}]`, e);
    });
  };
  const source = (loc: string, s: unknown): void => {
    if (!isObj(s)) {
      errors.push(`${loc}: expected an object`);
      return;
    }
    for (const f of ['title', 'url', 'claim']) if (!isStr(s[f])) errors.push(`${loc}.${f}: required string`);
    if (isStr(s.url) && !isHttpUrl(s.url)) errors.push(`${loc}.url: expected an http or https URL`);
    if (!isStr(s.accessed) || !DATE.test(s.accessed)) errors.push(`${loc}.accessed: required date YYYY-MM-DD`);
  };

  let groupIds = new Set<string>();
  if (value.groups !== undefined) groupIds = ids('groups', list('groups'));

  const parts = list('parts');
  const partIds = ids('parts', parts);
  parts.forEach((p, i) => {
    if (p.group !== undefined && (!isStr(p.group) || !groupIds.has(p.group))) {
      errors.push(`parts[${i}].group: unknown group ${JSON.stringify(p.group)}`);
    }
    if (p.evidence !== undefined) evidenceList(`parts[${i}].evidence`, p.evidence);
    if (p.entry !== undefined) evidenceList(`parts[${i}].entry`, p.entry);
    if (p.tests !== undefined && !isStrList(p.tests)) errors.push(`parts[${i}].tests: expected an array of globs`);
    if (!PART_KINDS.includes(p.kind as (typeof PART_KINDS)[number])) {
      errors.push(`parts[${i}].kind: unknown kind ${JSON.stringify(p.kind)}; expected one of ${PART_KINDS.join(', ')}`);
    }
    if (p.tech !== undefined && typeof p.tech !== 'string') errors.push(`parts[${i}].tech: expected a string`);
    if (p.paths !== undefined && !isStrList(p.paths)) errors.push(`parts[${i}].paths: expected an array of globs`);
  });

  const links = list('links');
  const linkIds = ids('links', links);
  links.forEach((l, i) => {
    if (l.evidence !== undefined) evidenceList(`links[${i}].evidence`, l.evidence);
    if (!LINK_KINDS.includes(l.kind as (typeof LINK_KINDS)[number])) {
      errors.push(`links[${i}].kind: unknown kind ${JSON.stringify(l.kind)}; expected one of ${LINK_KINDS.join(', ')}`);
    }
    for (const end of ['from', 'to']) {
      if (!isStr(l[end])) errors.push(`links[${i}].${end}: required part id`);
      else if (!partIds.has(l[end] as string)) errors.push(`links[${i}].${end}: unknown part "${l[end]}"`);
    }
  });

  const flows = list('flows');
  ids('flows', flows);
  flows.forEach((f, i) => {
    if (!Array.isArray(f.steps)) {
      errors.push(`flows[${i}].steps: expected an array`);
      return;
    }
    f.steps.forEach((s: unknown, j: number) => {
      if (!isObj(s)) {
        errors.push(`flows[${i}].steps[${j}]: expected an object`);
        return;
      }
      if (!isStr(s.ref) || (!partIds.has(s.ref) && !linkIds.has(s.ref))) {
        errors.push(`flows[${i}].steps[${j}].ref: unknown part or link ${JSON.stringify(s.ref)}`);
      }
      if (typeof s.note !== 'string') errors.push(`flows[${i}].steps[${j}].note: required string`);
    });
  });

  const refIds = new Set([...partIds, ...linkIds]);
  const decisions = value.decisions === undefined ? [] : list('decisions');
  const decisionIds = new Set<string>();
  if (value.decisions !== undefined) {
    for (const id of ids(
      'decisions',
      decisions.map((d) => ({ ...d, name: d.title, summary: 'x' })),
    ))
      decisionIds.add(id);
  }
  decisions.forEach((d, i) => {
    const loc = `decisions[${i}]`;
    if (!isStr(d.title)) errors.push(`${loc}.title: required string`);
    if (!isStr(d.chose)) errors.push(`${loc}.chose: required string`);
    if (!isStrList(d.refs)) errors.push(`${loc}.refs: expected an array of part or link ids`);
    else for (const r of d.refs) if (!refIds.has(r)) errors.push(`${loc}.refs: unknown part or link ${JSON.stringify(r)}`);
    if (!isStrList(d.tradeoffs)) errors.push(`${loc}.tradeoffs: expected an array of strings`);
    if (!Array.isArray(d.alternatives)) errors.push(`${loc}.alternatives: expected an array`);
    else {
      d.alternatives.forEach((a: unknown, j: number) => {
        if (!isObj(a) || !isStr(a.option) || !isStr(a.whyNot)) errors.push(`${loc}.alternatives[${j}]: expected option and whyNot strings`);
      });
    }
    evidenceList(`${loc}.evidence`, d.evidence ?? [], true);
    if (d.sources !== undefined) {
      if (!Array.isArray(d.sources)) errors.push(`${loc}.sources: expected an array`);
      else {
        d.sources.forEach((s: unknown, j: number) => {
          source(`${loc}.sources[${j}]`, s);
        });
      }
    }
  });

  const stories = value.stories === undefined ? [] : list('stories');
  if (value.stories !== undefined)
    ids(
      'stories',
      stories.map((s) => ({ ...s, name: s.title, summary: 'x' })),
    );
  stories.forEach((s, i) => {
    const loc = `stories[${i}]`;
    for (const f of ['title', 'hook']) if (!isStr(s[f])) errors.push(`${loc}.${f}: required string`);
    if (!isObj(s.arc)) errors.push(`${loc}.arc: expected an object`);
    else for (const f of ARC_FIELDS) if (!isStr(s.arc[f])) errors.push(`${loc}.arc.${f}: required`);
    if (!Array.isArray(s.beats)) {
      errors.push(`${loc}.beats: expected an array`);
      return;
    }
    s.beats.forEach((b: unknown, j: number) => {
      const bl = `${loc}.beats[${j}]`;
      if (!isObj(b)) {
        errors.push(`${bl}: expected an object`);
        return;
      }
      if (!isStr(b.text)) errors.push(`${bl}.text: required string`);
      if (!isStrList(b.highlight)) errors.push(`${bl}.highlight: expected an array of part or link ids`);
      else for (const h of b.highlight) if (!refIds.has(h)) errors.push(`${bl}.highlight: unknown part or link ${JSON.stringify(h)}`);
      if (!Array.isArray(b.refs) || b.refs.length === 0) {
        errors.push(`${bl}.refs: at least one required`);
        return;
      }
      b.refs.forEach((r: unknown, k: number) => {
        const rl = `${bl}.refs[${k}]`;
        if (!isObj(r)) {
          errors.push(`${rl}: expected an object`);
          return;
        }
        if (r.evidence !== undefined) evidence(`${rl}.evidence`, r.evidence);
        else if (r.pr !== undefined) {
          if (!Number.isInteger(r.pr)) errors.push(`${rl}.pr: expected a number`);
        } else if (r.hardProblem !== undefined) {
          if (!Number.isInteger(r.hardProblem)) errors.push(`${rl}.hardProblem: expected a number`);
        } else if (r.decision !== undefined) {
          if (typeof r.decision !== 'string' || !decisionIds.has(r.decision))
            errors.push(`${rl}.decision: unknown decision ${JSON.stringify(r.decision)}`);
        } else if (r.source !== undefined) source(`${rl}.source`, r.source);
        else errors.push(`${rl}: expected one of evidence, pr, hardProblem, decision, source`);
      });
    });
  });

  if (value.sources !== undefined) {
    if (!isObj(value.sources)) errors.push('sources: expected an object');
    else if (value.sources.hardProblems !== undefined && !isStr(value.sources.hardProblems))
      errors.push('sources.hardProblems: expected a path');
    else if (isStr(value.sources.hardProblems) && unsafePath(value.sources.hardProblems))
      errors.push('sources.hardProblems: expected a repo-relative path without ".." or backslashes');
  }

  return errors.length ? { map: null, errors } : { map: value as unknown as ArchitectureMap, errors: [] };
};

// ---- diff ----

function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (isObj(v))
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable(v[k])}`)
      .join(',')}}`;
  return JSON.stringify(v);
}

function diffSet(a: Array<{ id: string }>, b: Array<{ id: string }>): ArchDiffSet {
  const before = new Map(a.map((x) => [x.id, stable(x)]));
  const after = new Map(b.map((x) => [x.id, stable(x)]));
  const out: ArchDiffSet = { added: [], removed: [], changed: [] };
  for (const [id, v] of after) {
    if (!before.has(id)) out.added.push(id);
    else if (before.get(id) !== v) out.changed.push(id);
  }
  for (const id of before.keys()) if (!after.has(id)) out.removed.push(id);
  for (const l of [out.added, out.removed, out.changed]) l.sort();
  return out;
}

export const diff: ArchApi['diff'] = (a, b) => ({
  parts: diffSet(a?.parts ?? [], b?.parts ?? []),
  links: diffSet(a?.links ?? [], b?.links ?? []),
  flows: diffSet(a?.flows ?? [], b?.flows ?? []),
});

// ---- reading maps and files ----

async function readMap(dir: string, rel: string): Promise<{ present: boolean; map: ArchitectureMap | null; errors: string[] }> {
  let text: string;
  try {
    text = await readFile(join(dir, rel), 'utf8');
  } catch {
    return { present: false, map: null, errors: [] };
  }
  return { present: true, ...parseMap(text, rel) };
}

function parseMap(text: string, rel: string): { map: ArchitectureMap | null; errors: string[] } {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (e) {
    return { map: null, errors: [`${rel}: invalid JSON: ${(e as Error).message}`] };
  }
  return validate(value);
}

// Project files git knows about (tracked, plus untracked and not ignored), minus .agentkit/ and managed files.
async function projectFiles(dir: string): Promise<string[]> {
  let out: string;
  try {
    out = await git(dir, ['ls-files', '-co', '--exclude-standard', '-z']);
  } catch {
    return [];
  }
  let managed = new Set<string>();
  try {
    const lock = JSON.parse(await readFile(join(dir, LOCK_PATH), 'utf8')) as { files?: Record<string, string> };
    managed = new Set(Object.keys(lock.files ?? {}));
  } catch {
    // unmanaged project
  }
  return [...new Set(out.split('\0').filter(Boolean))].filter((f) => !f.startsWith('.agentkit/') && !managed.has(f)).sort();
}

function computeDrift(map: ArchitectureMap, files: string[]): ArchDrift {
  const considered = files.filter((f) => !matchesAny(f, map.ignore ?? []));
  const unmapped = considered.filter((f) => !map.parts.some((p) => matchesAny(f, p.paths ?? [])));
  const emptyParts = map.parts
    .filter((p) => (p.paths ?? []).length > 0 && !files.some((f) => matchesAny(f, p.paths ?? [])))
    .map((p) => p.id)
    .sort();
  return { unmapped, emptyParts };
}

// Repo-relative paths cited as evidence anywhere in the map.
export function evidencePaths(map: ArchitectureMap): string[] {
  const all: Array<{ path: string }> = [];
  for (const p of map.parts) all.push(...(p.evidence ?? []), ...(p.entry ?? []));
  for (const l of map.links) all.push(...(l.evidence ?? []));
  for (const d of map.decisions ?? []) all.push(...d.evidence);
  for (const s of map.stories ?? []) {
    for (const b of s.beats) for (const r of b.refs) if ('evidence' in r) all.push(r.evidence);
  }
  return [...new Set(all.map((e) => e.path))].sort();
}

async function missingEvidence(root: string, map: ArchitectureMap): Promise<string[]> {
  const out: string[] = [];
  for (const path of evidencePaths(map)) {
    const abs = resolve(root, path);
    const inside = abs.startsWith(`${root}/`);
    if (
      !inside ||
      !(await stat(abs).then(
        () => true,
        () => false,
      ))
    )
      out.push(path);
  }
  return out;
}

// ---- api ----

export const view: ArchApi['view'] = async (dir) => {
  const root = resolve(dir);
  const [cur, prop] = await Promise.all([readMap(root, MAP_PATH), readMap(root, PROPOSED_PATH)]);
  return {
    map: cur.map,
    errors: cur.errors,
    proposed: prop.map,
    proposedErrors: prop.errors,
    diff: prop.present && prop.map ? diff(cur.map, prop.map) : null,
    drift: cur.map ? computeDrift(cur.map, await projectFiles(root)) : null,
  };
};

export const history: ArchApi['history'] = async (dir) => {
  const root = resolve(dir);
  let log: string;
  try {
    log = await git(root, ['log', '--reverse', '--format=%H%x00%cI%x00%s', '--', MAP_PATH]);
  } catch {
    return [];
  }
  const entries: ArchTimelineEntry[] = [];
  let prev: ArchitectureMap | null = null;
  for (const line of log.split('\n')) {
    if (!line) continue;
    const [sha, date, subject] = line.split('\0');
    let parsed: { map: ArchitectureMap | null; errors: string[] };
    try {
      parsed = parseMap(await git(root, ['show', `${sha}:${MAP_PATH}`]), MAP_PATH);
    } catch {
      parsed = { map: null, errors: [`${MAP_PATH}: removed in this commit`] };
    }
    const patch = await git(root, ['show', sha, '--format=', '-U0', '--', '.agentkit/project.md']).catch(() => '');
    const decisions = patch
      .split('\n')
      .filter((l) => l.startsWith('+- '))
      .map((l) => l.slice(3).trim());
    entries.push({ sha, date, subject, decisions, map: parsed.map, errors: parsed.errors, diff: diff(prev, parsed.map) });
    if (parsed.map) prev = parsed.map;
  }
  return entries;
};

export const summary: ArchApi['summary'] = async (dir) => {
  const root = resolve(dir);
  const [cur, prop] = await Promise.all([readMap(root, MAP_PATH), readMap(root, PROPOSED_PATH)]);
  const out: ArchSummary = {
    present: cur.present,
    valid: cur.map !== null,
    proposed: prop.present,
    unmapped: 0,
    emptyParts: 0,
    missingEvidence: [],
  };
  if (cur.map) {
    out.missingEvidence = await missingEvidence(root, cur.map);
    const d = computeDrift(cur.map, await projectFiles(root));
    out.unmapped = d.unmapped.length;
    out.emptyParts = d.emptyParts.length;
  }
  return out;
};
