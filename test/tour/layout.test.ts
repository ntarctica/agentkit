import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type Box, layout } from '../../src/tour/layout.ts';
import type { ArchitectureMap } from '../../src/types.ts';

type Any = any;

function part(id: string, name: string, group?: string): Any {
  return { id, name, kind: 'module', summary: id, ...(group ? { group } : {}) };
}
function link(id: string, from: string, to: string): Any {
  return { id, from, to, kind: 'calls', summary: id };
}
function map(parts: Any[], links: Any[], groups?: Any[]): ArchitectureMap {
  return { version: 1, name: 'm', summary: 's', parts, links, flows: [], ...(groups ? { groups } : {}) } as Any;
}

const grouped = map(
  [
    part('cli', 'CLI'),
    part('core', 'Sync engine', 'engine'),
    part('eval', 'Eval runner', 'engine'),
    part('ui', 'Web UI', 'web'),
    part('api', 'HTTP server', 'web'),
  ],
  [link('l1', 'cli', 'core'), link('l2', 'core', 'eval'), link('l3', 'ui', 'api'), link('l4', 'api', 'core'), link('l5', 'eval', 'api')],
  [
    { id: 'engine', name: 'Engine', summary: '' },
    { id: 'web', name: 'Web', summary: '' },
  ],
);

const finite = (b: Box) => [b.x, b.y, b.w, b.h].every(Number.isFinite) && b.w > 0 && b.h > 0;
const overlap = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const inside = (c: Box, g: Box) => c.x >= g.x && c.y >= g.y && c.x + c.w <= g.x + g.w && c.y + c.h <= g.y + g.h;
const near = (p: [number, number], b: Box, t = 2) => p[0] >= b.x - t && p[0] <= b.x + b.w + t && p[1] >= b.y - t && p[1] <= b.y + b.h + t;

test('parts level: every part has a finite box and none overlap', async () => {
  const l = await layout(grouped, 'parts');
  assert.equal(l.parts.length, 5);
  assert.ok(l.parts.every(finite));
  for (let i = 0; i < l.parts.length; i++) for (let j = i + 1; j < l.parts.length; j++) assert.ok(!overlap(l.parts[i], l.parts[j]));
  assert.ok(l.width > 0 && l.height > 0);
});

test('parts level: grouped parts sit inside their group box', async () => {
  const l = await layout(grouped, 'parts');
  assert.deepEqual(l.groups.map((g) => g.id).sort(), ['engine', 'web']);
  const g = (id: string) => l.groups.find((x) => x.id === id) as Box;
  const p = (id: string) => l.parts.find((x) => x.id === id) as Box;
  for (const [pid, gid] of [
    ['core', 'engine'],
    ['eval', 'engine'],
    ['ui', 'web'],
    ['api', 'web'],
  ])
    assert.ok(inside(p(pid), g(gid)), pid);
});

test('parts level: link routes start at the source and end at the target', async () => {
  const l = await layout(grouped, 'parts');
  assert.equal(l.links.length, 5);
  for (const m of grouped.links) {
    const r = l.links.find((x) => x.id === m.id);
    assert.ok(r, m.id);
    assert.ok(r.points.length >= 2);
    const from = l.parts.find((x) => x.id === m.from) as Box;
    const to = l.parts.find((x) => x.id === m.to) as Box;
    assert.ok(near(r.points[0], from), `${m.id} start`);
    assert.ok(near(r.points[r.points.length - 1], to), `${m.id} end`);
  }
});

test('layout is deterministic', async () => {
  assert.deepEqual(await layout(grouped, 'parts'), await layout(grouped, 'parts'));
  assert.deepEqual(await layout(grouped, 'system'), await layout(grouped, 'system'));
});

test('system level: groups collapse and links merge', async () => {
  const l = await layout(grouped, 'system');
  assert.deepEqual(l.groups, []);
  assert.deepEqual(l.parts.map((b) => b.id).sort(), ['cli', 'engine', 'web']);
  assert.ok(l.parts.every(finite));
  // l1: cli->engine; l2 internal (dropped); l3 internal; l4: web->engine; l5: engine->web
  assert.deepEqual(l.links.map((r) => r.id).sort(), ['cli->engine', 'engine->web', 'web->engine']);
});

test('system level: duplicate links between the same nodes merge', async () => {
  const m = map(
    [part('a', 'A', 'g'), part('b', 'B', 'g'), part('c', 'C')],
    [link('1', 'c', 'a'), link('2', 'c', 'b')],
    [{ id: 'g', name: 'G', summary: '' }],
  );
  const l = await layout(m, 'system');
  assert.deepEqual(
    l.links.map((r) => r.id),
    ['c->g'],
  );
});

test('no groups, two parts', async () => {
  const m = map([part('a', 'A'), part('b', 'B')], [link('x', 'a', 'b')]);
  for (const level of ['system', 'parts'] as const) {
    const l = await layout(m, level);
    assert.equal(l.parts.length, 2);
    assert.deepEqual(l.groups, []);
    assert.equal(l.links.length, 1);
    assert.ok(!overlap(l.parts[0], l.parts[1]));
  }
});
