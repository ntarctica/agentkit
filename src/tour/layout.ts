import ELK from 'elkjs/lib/elk.bundled.js';
import type { ArchitectureMap } from '../types.ts';

export interface Box {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface Route {
  id: string;
  points: Array<[number, number]>;
}
export interface Layout {
  width: number;
  height: number;
  parts: Box[];
  groups: Box[];
  links: Route[];
}

// Read through a structural type until `group` and `groups` are part of ArchitectureMap.
type GroupedMap = ArchitectureMap & {
  groups?: Array<{ id: string; name: string; summary?: string }>;
  parts: Array<ArchitectureMap['parts'][number] & { group?: string }>;
};

const CHAR_W = 8;
const MIN_W = 120;
const PAD_W = 32;
const BOX_H = 48;

interface ElkNode {
  id: string;
  width?: number;
  height?: number;
  x?: number;
  y?: number;
  children?: ElkNode[];
  edges?: ElkEdge[];
  layoutOptions?: Record<string, string>;
}
interface ElkEdge {
  id: string;
  sources: string[];
  targets: string[];
  container?: string;
  sections?: Array<{
    startPoint: { x: number; y: number };
    endPoint: { x: number; y: number };
    bendPoints?: Array<{ x: number; y: number }>;
  }>;
}

const r1 = (n: number): number => Math.round(n * 10) / 10;
const boxW = (name: string): number => Math.max(MIN_W, name.length * CHAR_W + PAD_W);

const OPTIONS: Record<string, string> = {
  'elk.algorithm': 'layered',
  'elk.direction': 'RIGHT',
  'elk.edgeRouting': 'ORTHOGONAL',
  'elk.hierarchyHandling': 'INCLUDE_CHILDREN',
  'elk.randomSeed': '1',
  'elk.spacing.nodeNode': '32',
  'elk.layered.spacing.nodeNodeBetweenLayers': '56',
  'elk.padding': '[top=16,left=16,bottom=16,right=16]',
};
const GROUP_OPTIONS: Record<string, string> = { 'elk.padding': '[top=32,left=16,bottom=16,right=16]' };

export async function layout(map: ArchitectureMap, level: 'system' | 'parts'): Promise<Layout> {
  const m = map as GroupedMap;
  const groupIds = new Set((m.groups ?? []).map((g) => g.id));
  const groupOf = (p: { group?: string }): string | undefined => (p.group && groupIds.has(p.group) ? p.group : undefined);
  const partGroup = new Map(m.parts.map((p) => [p.id, groupOf(p)]));

  const root: ElkNode = { id: 'root', layoutOptions: OPTIONS, children: [], edges: [] };
  const children = root.children as ElkNode[];
  const edges = root.edges as ElkEdge[];
  const groupNode = new Map<string, ElkNode>();
  const used = new Set(m.parts.map((p) => groupOf(p)).filter((g): g is string => !!g));

  if (level === 'system') {
    for (const g of m.groups ?? []) if (used.has(g.id)) children.push({ id: g.id, width: boxW(g.name), height: BOX_H });
    for (const p of m.parts) if (!groupOf(p)) children.push({ id: p.id, width: boxW(p.name), height: BOX_H });
    const seen = new Set<string>();
    const node = (id: string): string => partGroup.get(id) ?? id;
    for (const l of m.links) {
      const from = node(l.from);
      const to = node(l.to);
      const id = `${from}->${to}`;
      if (from === to || seen.has(id)) continue;
      seen.add(id);
      edges.push({ id, sources: [from], targets: [to] });
    }
  } else {
    for (const g of m.groups ?? []) {
      if (!used.has(g.id)) continue;
      const n: ElkNode = { id: g.id, children: [], layoutOptions: GROUP_OPTIONS };
      groupNode.set(g.id, n);
      children.push(n);
    }
    for (const p of m.parts) {
      const g = groupOf(p);
      const n: ElkNode = { id: p.id, width: boxW(p.name), height: BOX_H };
      ((g ? groupNode.get(g)?.children : undefined) ?? children).push(n);
    }
    for (const l of m.links) edges.push({ id: l.id, sources: [l.from], targets: [l.to] });
  }

  const out = (await new (ELK as unknown as new () => { layout(g: never): Promise<unknown> })().layout(root as never)) as ElkNode;

  const parts: Box[] = [];
  const groups: Box[] = [];
  const walk = (n: ElkNode, ox: number, oy: number, isGroup: boolean): void => {
    const x = ox + (n.x ?? 0);
    const y = oy + (n.y ?? 0);
    const box = { id: n.id, x: r1(x), y: r1(y), w: r1(n.width ?? 0), h: r1(n.height ?? 0) };
    (isGroup ? groups : parts).push(box);
    for (const c of n.children ?? []) walk(c, x, y, false);
  };
  for (const c of out.children ?? []) {
    if (groupNode.has(c.id)) {
      walk({ ...c, children: [] }, 0, 0, true);
      for (const k of c.children ?? []) walk(k, c.x ?? 0, c.y ?? 0, false);
    } else walk(c, 0, 0, false);
  }

  const links: Route[] = [];
  const origin = new Map([...groups].map((g) => [g.id, g]));
  for (const e of out.edges ?? []) {
    // Section points are relative to the edge's container node.
    const o = e.container ? origin.get(e.container) : undefined;
    const dx = o?.x ?? 0;
    const dy = o?.y ?? 0;
    const points: Array<[number, number]> = [];
    for (const s of e.sections ?? []) {
      for (const p of [s.startPoint, ...(s.bendPoints ?? []), s.endPoint]) points.push([r1(p.x + dx), r1(p.y + dy)]);
    }
    links.push({ id: e.id, points });
  }

  return { width: r1(out.width ?? 0), height: r1(out.height ?? 0), parts, groups, links };
}
