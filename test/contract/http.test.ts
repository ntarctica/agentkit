// Boundary contract for the HTTP API consumed by ui/. Asserts status codes, content types and the
// shape of each payload against src/types.ts, independent of how the handler is implemented.
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, test } from 'node:test';
import { VERBS } from '../../src/types.ts';
import { createHandler } from '../../src/ui/server.ts';
import type { Fakes, Fixture } from '../ui/fakes.ts';
import { listen, makeFakes, makeFixture, parseAgent, post, RUN_ID, record } from '../ui/fakes.ts';

let fx: Fixture;
let fakes: Fakes;
let server: Server;
let url: string;

before(async () => {
  fx = await makeFixture();
  fakes = makeFakes(fx.root);
  ({ server, url } = await listen(createHandler({ core: fakes.core, evals: fakes.evals, parseAgent, ...fx })));
});

after(() => {
  server.closeAllConnections();
  server.close();
});

type Json = Record<string, unknown>;

async function json(path: string, status = 200): Promise<unknown> {
  const res = await fetch(url + path);
  assert.equal(res.status, status, path);
  assert.match(res.headers.get('content-type') ?? '', /^application\/json/, path);
  return res.json();
}

function assertTypes(obj: Json, spec: Record<string, string>, label: string): void {
  for (const [key, type] of Object.entries(spec)) {
    const optional = type.endsWith('?');
    const want = optional ? type.slice(0, -1) : type;
    const v = obj[key];
    if (v === undefined && optional) continue;
    const got = Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v;
    assert.equal(got, want, `${label}.${key}`);
  }
}

const SYNC_RESULT = { written: 'array', removed: 'array', unchanged: 'array', conflicts: 'array' };
const PROJECT = {
  name: 'string',
  path: 'string',
  managed: 'boolean',
  kitVersion: 'string?',
  kitSha: 'string?',
  current: 'boolean',
  drift: 'array',
  verbs: 'object',
};
const RUN_META = {
  runId: 'string',
  startedAt: 'string',
  finishedAt: 'string?',
  tasks: 'array',
  agents: 'array',
  configs: 'array',
  trials: 'number',
};
const RECORD = {
  runId: 'string',
  taskId: 'string',
  agent: 'string',
  config: 'string',
  trial: 'number',
  pass: 'boolean',
  durationMs: 'number',
  diffFiles: 'number',
  diffLines: 'number',
  outOfScopeFiles: 'number',
  transcriptPath: 'string',
  startedAt: 'string',
};
const CELL = {
  agent: 'string',
  config: 'string',
  tasks: 'number',
  n: 'number',
  passes: 'number',
  passRate: 'number',
  wilson95: 'array',
  passAt1: 'number',
  passHatK: 'number',
  k: 'number',
  medianDurationMs: 'number',
};

function assertProject(p: Json): void {
  assertTypes(p, PROJECT, 'ProjectStatus');
  assert.deepEqual(Object.keys(p.verbs as Json).sort(), [...VERBS].sort());
  for (const d of p.drift as Json[]) assertTypes(d, { path: 'string', kind: 'string' }, 'DriftEntry');
}

test('GET /api/projects -> 200 ProjectStatus[]', async () => {
  const body = (await json('/api/projects')) as Json[];
  assert.ok(Array.isArray(body) && body.length > 0);
  body.forEach(assertProject);
});

test('GET /api/projects/:name -> 200 ProjectStatus | 404 {error}', async () => {
  assertProject((await json('/api/projects/alpha')) as Json);
  assertTypes((await json('/api/projects/absent', 404)) as Json, { error: 'string' }, 'error');
});

test('POST /api/projects/:name/sync|init -> 200 SyncResult; GET -> 405', async () => {
  for (const verb of ['sync', 'init']) {
    const res = await post(`${url}/api/projects/alpha/${verb}`, {});
    assert.equal(res.status, 200);
    assertTypes((await res.json()) as Json, SYNC_RESULT, 'SyncResult');
    assertTypes((await json(`/api/projects/alpha/${verb}`, 405)) as Json, { error: 'string' }, 'error');
  }
});

test('GET /api/evals/tasks -> 200 Task[]', async () => {
  const body = (await json('/api/evals/tasks')) as Json[];
  assert.ok(Array.isArray(body));
  for (const t of body)
    assertTypes(t, { id: 'string', prompt: 'string', graderFiles: 'array', timeoutSec: 'number', meta: 'object' }, 'Task');
});

test('GET /api/evals/runs -> 200 RunMeta[]', async () => {
  const body = (await json('/api/evals/runs')) as Json[];
  assert.ok(Array.isArray(body));
  for (const m of body) assertTypes(m, RUN_META, 'RunMeta');
});

test('GET /api/evals/runs/:id -> 200 {meta, records, report} | 404 {error}', async () => {
  const body = (await json(`/api/evals/runs/${RUN_ID}`)) as { meta: Json; records: Json[]; report: { cells: Json[]; comparisons: Json[] } };
  assert.deepEqual(Object.keys(body).sort(), ['meta', 'records', 'report']);
  assertTypes(body.meta, RUN_META, 'RunMeta');
  for (const r of body.records) assertTypes(r, RECORD, 'TrialRecord');
  assert.ok(Array.isArray(body.report.cells) && Array.isArray(body.report.comparisons));
  for (const c of body.report.cells) {
    assertTypes(c, CELL, 'CellStats');
    assert.equal((c.wilson95 as number[]).length, 2);
  }
  assertTypes((await json('/api/evals/runs/absent', 404)) as Json, { error: 'string' }, 'error');
});

test('GET transcript -> 200 text/plain | 400 without path | 404 outside run dir', async () => {
  const ok = await fetch(`${url}/api/evals/runs/${RUN_ID}/transcript?path=${encodeURIComponent(record().transcriptPath)}`);
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get('content-type') ?? '', /^text\/plain/);
  await ok.text();
  assertTypes((await json(`/api/evals/runs/${RUN_ID}/transcript`, 400)) as Json, { error: 'string' }, 'error');
  assertTypes(
    (await json(`/api/evals/runs/${RUN_ID}/transcript?path=..%2F..%2F..%2Fsecret.txt`, 404)) as Json,
    { error: 'string' },
    'error',
  );
});

test('POST /api/evals/runs -> 400 {error} | 202 {started:true} | 409 {error}', async () => {
  const bad = await post(`${url}/api/evals/runs`, { agents: 'fake:pass' });
  assert.equal(bad.status, 400);
  assertTypes((await bad.json()) as Json, { error: 'string' }, 'error');

  const body = { agents: ['fake:pass'], configs: ['default'], trials: 1 };
  const ok = await post(`${url}/api/evals/runs`, body);
  assert.equal(ok.status, 202);
  assert.deepEqual(await ok.json(), { started: true });
  const busy = await post(`${url}/api/evals/runs`, body);
  assert.equal(busy.status, 409);
  assertTypes((await busy.json()) as Json, { error: 'string' }, 'error');
  fakes.finishRun();
});

test('GET /api/events -> 200 text/event-stream opening with a status event', async () => {
  const res = await fetch(`${url}/api/events`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /^text\/event-stream/);
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  const { value } = await reader.read();
  assert.match(value ?? '', /^event: status\ndata: \{"busy":(true|false)\}\n\n/);
  await reader.cancel();
});

test('unknown API route -> 404 {error}; unsupported method on static -> 405', async () => {
  assertTypes((await json('/api/nope', 404)) as Json, { error: 'string' }, 'error');
  assert.equal((await post(`${url}/`, {})).status, 405);
});
