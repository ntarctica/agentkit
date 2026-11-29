// Deterministic layout for architecture maps. No DOM: Node tests import this file.
// Parts sit in columns by kind (left to right: people, apps, agents, services, jobs, queues, stores,
// external systems). Within a column, parts are ordered to reduce link crossings, ties broken by id.

export const KIND_ORDER = ['human', 'app', 'agent', 'service', 'job', 'queue', 'store', 'external', 'other'];
export const NODE_W = 168;
export const NODE_H = 60;
const PAD = 24;
const MIN_COL_GAP = 56;
const ROW_GAP = 28;
const SWEEPS = 4;

const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export function layout(map, { width = 1000 } = {}) {
  const parts = [...(map.parts ?? [])];
  const links = (map.links ?? []).filter((l) => parts.some((p) => p.id === l.from) && parts.some((p) => p.id === l.to));
  const kindOf = (p) => (KIND_ORDER.includes(p.kind) ? p.kind : 'other');
  const kinds = KIND_ORDER.filter((k) => parts.some((p) => kindOf(p) === k));
  const columns = kinds.map((k) => parts.filter((p) => kindOf(p) === k).sort(byId));
  const colOf = new Map();
  columns.forEach((col, c) => {
    for (const p of col) colOf.set(p.id, c);
  });

  const neighbours = new Map(parts.map((p) => [p.id, []]));
  for (const l of links) {
    if (l.from === l.to) continue;
    neighbours.get(l.from).push(l.to);
    neighbours.get(l.to).push(l.from);
  }

  // Barycenter sweeps: order each column by the mean row of its neighbours in other columns.
  const rowOf = new Map();
  const index = () => {
    for (const col of columns) {
      col.forEach((p, r) => {
        rowOf.set(p.id, r);
      });
    }
  };
  index();
  for (let sweep = 0; sweep < SWEEPS; sweep++) {
    const order = sweep % 2 === 0 ? columns : [...columns].reverse();
    for (const col of order) {
      const key = new Map(
        col.map((p) => {
          const ns = neighbours.get(p.id).filter((n) => colOf.get(n) !== colOf.get(p.id));
          return [p.id, ns.length ? ns.reduce((s, n) => s + rowOf.get(n), 0) / ns.length : rowOf.get(p.id)];
        }),
      );
      col.sort((a, b) => key.get(a.id) - key.get(b.id) || byId(a, b));
      index();
    }
  }

  const cols = Math.max(columns.length, 1);
  const gap = cols > 1 ? Math.max(MIN_COL_GAP, (width - 2 * PAD - cols * NODE_W) / (cols - 1)) : 0;
  const tallest = Math.max(0, ...columns.map((c) => c.length));
  const colHeight = (n) => n * NODE_H + Math.max(0, n - 1) * ROW_GAP;
  const height = 2 * PAD + colHeight(tallest);
  const nodes = [];
  columns.forEach((col, c) => {
    const top = PAD + (colHeight(tallest) - colHeight(col.length)) / 2;
    col.forEach((p, r) => {
      nodes.push({ id: p.id, x: round(PAD + c * (NODE_W + gap)), y: round(top + r * (NODE_H + ROW_GAP)), w: NODE_W, h: NODE_H });
    });
  });
  const at = new Map(nodes.map((n) => [n.id, n]));

  // Links between the same pair of parts fan out so they stay distinguishable.
  const pairCount = new Map();
  const edges = [...links].sort(byId).map((l) => {
    const pair = [l.from, l.to].sort().join('\0');
    const k = pairCount.get(pair) ?? 0;
    pairCount.set(pair, k + 1);
    const offset = (k % 2 === 0 ? 1 : -1) * Math.ceil(k / 2) * 10;
    return { id: l.id, points: route(at.get(l.from), at.get(l.to), offset) };
  });

  const right = Math.max(0, ...nodes.map((n) => n.x + n.w));
  return { width: round(Math.max(width, right + PAD)), height: round(height), nodes, edges };
}

// Cubic Bézier control points [start, c1, c2, end] between two boxes.
function route(a, b, offset) {
  const ay = a.y + a.h / 2 + offset;
  const by = b.y + b.h / 2 + offset;
  if (a.id === b.id) {
    const x = a.x + a.w;
    return [pt(x, ay - 12), pt(x + 48, ay - 32), pt(x + 48, ay + 32), pt(x, ay + 12)];
  }
  if (a.x === b.x) {
    // Same column: leave and enter on the right, bulging outwards.
    const x = a.x + a.w;
    const bulge = 40 + Math.abs(by - ay) / 6;
    return [pt(x, ay), pt(x + bulge, ay), pt(x + bulge, by), pt(x, by)];
  }
  const forward = a.x < b.x;
  const sx = forward ? a.x + a.w : a.x;
  const ex = forward ? b.x : b.x + b.w;
  const dx = (ex - sx) / 2;
  return [pt(sx, ay), pt(sx + dx, ay), pt(ex - dx, by), pt(ex, by)];
}

const round = (v) => Math.round(v * 10) / 10;
const pt = (x, y) => ({ x: round(x), y: round(y) });
