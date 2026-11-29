import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, test } from 'node:test';
import { createHandler } from '../../src/ui/server.ts';
import type { Fakes, Fixture } from './fakes.ts';
import { listen, makeFakes, makeFixture, meta, parseAgent, post, RUN_ID, rawGet, record } from './fakes.ts';

let fx: Fixture;
let fakes: Fakes;
let server: Server;
let url: string;
let port: number;

before(async () => {
  fx = await makeFixture();
  fakes = makeFakes(fx.root);
  ({ server, url, port } = await listen(createHandler({ core: fakes.core, evals: fakes.evals, parseAgent, ...fx })));
});

after(() => {
  server.closeAllConnections();
  server.close();
});

const lastCall = (fn: string) => fakes.calls.findLast((c) => c.fn === fn);

test('GET /api/projects lists projects under root', async () => {
  const res = await fetch(`${url}/api/projects`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { name: string }[];
  assert.deepEqual(
    body.map((p) => p.name),
    ['alpha', 'beta', 'gamma'],
  );
  assert.deepEqual(lastCall('discoverProjects')?.args, [fx.root]);
});

test('GET /api/projects/:name returns status for an existing directory', async () => {
  const res = await fetch(`${url}/api/projects/beta`);
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as { drift: unknown[] }).drift.length, 1);
  assert.deepEqual(lastCall('status')?.args, [`${fx.root}/beta`]);
});

test('project name: unknown, non-directory and traversal forms are 404 and never reach core', async () => {
  const before = fakes.calls.length;
  for (const name of ['nope', 'not-a-dir', '..', '..%2f..', '..%2Falpha', 'alpha%2f..%2f..', '%2e%2e', '..%5c..', '.']) {
    const res = await rawGet(port, `/api/projects/${name}`);
    assert.equal(res.status, 404, name);
    assert.ok(JSON.parse(res.body).error, name);
  }
  const res = await post(`${url}/api/projects/..%2f../sync`, {});
  assert.equal(res.status, 404);
  assert.equal(fakes.calls.length, before);
});

test('POST sync passes force through; init calls core.init', async () => {
  let res = await post(`${url}/api/projects/alpha/sync`, { force: true });
  assert.equal(res.status, 200);
  assert.deepEqual(((await res.json()) as { written: string[] }).written, ['AGENTS.md']);
  assert.deepEqual(lastCall('sync')?.args, [`${fx.root}/alpha`, { force: true }]);

  res = await post(`${url}/api/projects/alpha/sync`, {});
  assert.deepEqual(lastCall('sync')?.args, [`${fx.root}/alpha`, { force: false }]);

  res = await post(`${url}/api/projects/alpha/sync`, { force: 'yes' });
  assert.deepEqual(lastCall('sync')?.args[1], { force: false }, 'only literal true forces');

  res = await post(`${url}/api/projects/gamma/init`, {});
  assert.equal(res.status, 200);
  assert.equal(lastCall('init')?.args[0], `${fx.root}/gamma`);
});

test('invalid JSON body is 400', async () => {
  const res = await fetch(`${url}/api/projects/alpha/sync`, { method: 'POST', body: '{nope' });
  assert.equal(res.status, 400);
});

test('static: index, assets and MIME types', async () => {
  let res = await fetch(`${url}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /^text\/html/);
  assert.match(await res.text(), /agentkit/);
  res = await fetch(`${url}/app.js`);
  assert.match(res.headers.get('content-type') ?? '', /^text\/javascript/);
  await res.text();
  res = await fetch(`${url}/styles.css`);
  assert.match(res.headers.get('content-type') ?? '', /^text\/css/);
  await res.text();
  assert.equal((await fetch(`${url}/missing.js`)).status, 404);
});

test('static: traversal is rejected', async () => {
  for (const path of [
    '/../secret.txt',
    '/..%2fsecret.txt',
    '/%2e%2e/secret.txt',
    '/x/../../secret.txt',
    '/..%5csecret.txt',
    '//etc/passwd',
    '/%00',
  ]) {
    const res = await rawGet(port, path);
    assert.ok(res.status === 403 || res.status === 404, `${path} -> ${res.status}`);
    assert.doesNotMatch(res.body, /outside every served directory/, path);
  }
});

test('non-loopback Host and cross-origin POST are refused', async () => {
  assert.equal((await rawGet(port, '/api/projects', { host: 'evil.example' })).status, 403);
  const calls = fakes.calls.length;
  const res = await post(`${url}/api/projects/alpha/sync`, { force: true }, { origin: 'http://evil.example' });
  assert.equal(res.status, 403);
  assert.equal(fakes.calls.length, calls);
});

test('GET /api/evals/runs/:id includes meta, records and report; k defaults to 3', async () => {
  let res = await fetch(`${url}/api/evals/runs/${RUN_ID}`);
  assert.equal(res.status, 200);
  let body = (await res.json()) as {
    meta: { runId: string };
    records: unknown[];
    report: { cells: { k: number }[]; comparisons: unknown[] };
  };
  assert.equal(body.meta.runId, RUN_ID);
  assert.equal(body.records.length, 2);
  assert.equal(body.report.cells[0].k, 3);
  res = await fetch(`${url}/api/evals/runs/${RUN_ID}?k=5`);
  body = (await res.json()) as typeof body;
  assert.equal(body.report.cells[0].k, 5);
  assert.equal((await fetch(`${url}/api/evals/runs/${RUN_ID}?k=zero`)).status, 400);
  assert.equal((await fetch(`${url}/api/evals/runs/unknown-run`)).status, 404);
});

test('transcript is served as text and confined to results/<id>', async () => {
  const good = await fetch(`${url}/api/evals/runs/${RUN_ID}/transcript?path=${encodeURIComponent(record().transcriptPath)}`);
  assert.equal(good.status, 200);
  assert.match(good.headers.get('content-type') ?? '', /^text\/plain/);
  assert.match(await good.text(), /"type":"result"/);
  for (const p of [
    '../../../secret.txt',
    '../other-run/records.jsonl',
    '/etc/passwd',
    'transcripts/../../other-run/records.jsonl',
    'transcripts',
  ]) {
    const res = await fetch(`${url}/api/evals/runs/${RUN_ID}/transcript?path=${encodeURIComponent(p)}`);
    assert.equal(res.status, 404, p);
    assert.doesNotMatch(await res.text(), /another run|outside every/, p);
  }
  assert.equal((await fetch(`${url}/api/evals/runs/${RUN_ID}/transcript`)).status, 400);
  assert.equal((await rawGet(port, '/api/evals/runs/..%2f..%2f/transcript?path=secret.txt')).status, 404);
});

test('POST /api/evals/runs validates the body', async () => {
  for (const body of [
    {},
    { agents: [], configs: ['default'], trials: 1 },
    { agents: ['fake:pass'], configs: 'default', trials: 1 },
    { agents: ['fake:pass'], configs: ['default'], trials: 0 },
    { agents: ['bogus'], configs: ['default'], trials: 1 },
  ]) {
    const res = await post(`${url}/api/evals/runs`, body);
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  assert.equal(lastCall('runEval'), undefined);
});

test('POST /api/evals/runs: 202, then 409 while busy, SSE carries records and completion', async () => {
  const sse = await fetch(`${url}/api/events`);
  assert.match(sse.headers.get('content-type') ?? '', /^text\/event-stream/);
  const reader = sse.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buf = '';
  const until = async (re: RegExp) => {
    while (!re.test(buf)) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`stream ended before ${re}`);
      buf += value;
    }
  };
  await until(/event: status\ndata: \{"busy":false\}/);

  const body = { agents: ['fake:pass', ' fake:fail '], configs: ['default', 'none'], trials: 2, taskIds: ['fix-null-deref'] };
  const first = await post(`${url}/api/evals/runs`, body);
  assert.equal(first.status, 202);
  assert.deepEqual(await first.json(), { started: true });
  const opts = lastCall('runEval')?.args[0] as {
    evalsDir: string;
    agents: { id: string }[];
    configs: string[];
    trials: number;
    taskIds: string[];
  };
  assert.equal(opts.evalsDir, fx.evalsDir);
  assert.deepEqual(
    opts.agents.map((a) => a.id),
    ['fake:pass', 'fake:fail'],
  );
  assert.deepEqual([opts.configs, opts.trials, opts.taskIds], [['default', 'none'], 2, ['fix-null-deref']]);

  const second = await post(`${url}/api/evals/runs`, body);
  assert.equal(second.status, 409);
  assert.ok(((await second.json()) as { error: string }).error);

  fakes.emitRecord(record({ trial: 7 }));
  await until(/event: record\ndata: .*"trial":7/);
  fakes.finishRun();
  await until(/event: run-finished\ndata: /);
  assert.match(buf, new RegExp(`event: run-finished\\ndata: .*"runId":"${meta.runId}"`));
  await reader.cancel();

  // The slot frees once the run settles; a failed run frees it too.
  const third = await post(`${url}/api/evals/runs`, body);
  assert.equal(third.status, 202);
  fakes.failRun(new Error('boom'));
  await new Promise((r) => setImmediate(r));
  const fourth = await post(`${url}/api/evals/runs`, body);
  assert.equal(fourth.status, 202);
  fakes.finishRun();
});
