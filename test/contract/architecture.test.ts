// Boundary suite for the architecture view: map validation, the /api/projects/:name/architecture routes
// (map, proposal diff, drift, history, part detail), `agentkit status`, kit workflows, the deterministic
// layout used by ui/, and agentkit's own map.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import * as core from '../../src/core/index.ts';
import * as evals from '../../src/eval/index.ts';
import { PKG_ROOT, UI_DIR } from '../../src/paths.ts';
import { createHandler } from '../../src/ui/server.ts';
import { exists, read, tmpProject } from '../core/helpers.ts';
import { listen, parseAgent } from '../ui/fakes.ts';

type Json = Record<string, unknown>;
const MAP = '.agentkit/architecture.json';
const PROPOSED = '.agentkit/architecture.proposed.json';
const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;

// biome-ignore lint/suspicious/noExplicitAny: the module does not exist until execute
const arch = (): Promise<any> => import('../../src/arch/index.ts');

// A scheduling app: the kind of system the view must describe without knowing the domain.
const SCHEDULER = {
  version: 1,
  name: 'scheduler',
  summary: 'Booking app with email reminders.',
  parts: [
    { id: 'user', name: 'Customer', kind: 'human', summary: 'Books appointments.' },
    { id: 'web', name: 'Web app', kind: 'app', summary: 'Booking UI.', tech: 'React', paths: ['src/web/**'] },
    { id: 'api', name: 'API', kind: 'service', summary: 'Bookings and availability.', paths: ['src/api/**'] },
    { id: 'db', name: 'Database', kind: 'store', summary: 'Bookings.', tech: 'Postgres' },
    { id: 'reminders', name: 'Reminder job', kind: 'job', summary: 'Sends reminders.', paths: ['src/jobs/**'] },
    { id: 'calendar', name: 'Google Calendar', kind: 'external', summary: 'Availability source.' },
    { id: 'mailer', name: 'Mailer', kind: 'service', summary: 'Email sending.', paths: ['src/mailer/**'] },
  ],
  links: [
    { id: 'user-web', from: 'user', to: 'web', kind: 'calls', summary: 'Uses the booking UI.' },
    { id: 'web-api', from: 'web', to: 'api', kind: 'calls', summary: 'REST.' },
    { id: 'api-db', from: 'api', to: 'db', kind: 'writes', summary: 'Stores bookings.' },
    { id: 'reminders-db', from: 'reminders', to: 'db', kind: 'reads', summary: 'Upcoming bookings.' },
    { id: 'reminders-calendar', from: 'reminders', to: 'calendar', kind: 'calls', summary: 'Checks conflicts.' },
  ],
  flows: [
    {
      id: 'book',
      name: 'Book an appointment',
      steps: [
        { ref: 'user-web', note: 'Customer picks a slot.' },
        { ref: 'web-api', note: 'Web posts the booking.' },
        { ref: 'api-db', note: 'API stores it.' },
      ],
    },
  ],
  ignore: ['docs/**', 'package.json'],
};

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], {
    encoding: 'utf8',
  }).trim();
}

async function put(dir: string, rel: string, content: string): Promise<void> {
  await mkdir(dirname(join(dir, rel)), { recursive: true });
  await writeFile(join(dir, rel), content);
}

// A git project under a root dir (the UI lists projects as root subdirectories).
async function schedulerProject(): Promise<{ root: string; dir: string }> {
  const dir = await tmpProject('scheduler');
  await put(dir, 'src/web/app.tsx', 'export const App = 1;\n');
  await put(dir, 'src/api/server.ts', 'export const server = 1;\n');
  await put(dir, 'src/api/routes.ts', 'export const routes = 1;\n');
  await put(dir, 'src/jobs/reminders.ts', 'export const job = 1;\n');
  await put(dir, 'docs/notes.md', 'notes\n');
  await put(dir, 'package.json', '{}\n');
  await put(dir, 'scripts/stray.sh', 'echo stray\n');
  await put(dir, 'AGENTS.md', 'managed\n');
  await put(dir, '.agentkit/lock.json', json({ kit: { version: '0', sha: 'x' }, config: 'default', files: { 'AGENTS.md': 'h' } }));
  await put(dir, MAP, json(SCHEDULER));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'Initial scheduler');
  return { root: dirname(dir), dir };
}

// ---- HTTP fixture ----

let server: Server;
let url: string;
let fx: { root: string; dir: string };

before(async () => {
  fx = await schedulerProject();
  const evalsDir = await mkdtemp(join(tmpdir(), 'agentkit-arch-evals-'));
  const handlerDeps = { core, evals, arch: await arch().catch(() => undefined), parseAgent, root: fx.root, evalsDir, uiDir: UI_DIR };
  ({ server, url } = await listen(createHandler(handlerDeps as unknown as Parameters<typeof createHandler>[0])));
});

after(() => {
  server.closeAllConnections();
  server.close();
});

async function getJson(path: string, status = 200): Promise<Json> {
  const res = await fetch(url + path);
  assert.equal(res.status, status, `${path}: ${res.status}`);
  assert.match(res.headers.get('content-type') ?? '', /^application\/json/, path);
  return (await res.json()) as Json;
}

// ---- validation ----

test('validate accepts a well-formed map', async () => {
  const { validate } = await arch();
  const r = validate(clone(SCHEDULER));
  assert.deepEqual(r.errors, []);
  assert.equal(r.map.parts.length, 7);
});

test('validate reports each problem with its location', async () => {
  const { validate } = await arch();
  const bad = clone(SCHEDULER) as Json & typeof SCHEDULER;
  (bad as Json).version = 2;
  bad.parts.push({ ...bad.parts[1] }); // duplicate id "web"
  bad.parts[2] = { ...bad.parts[2], kind: 'microservice' as 'service' };
  bad.links[1] = { ...bad.links[1], to: 'crm' };
  bad.flows[0].steps.push({ ref: 'nope', note: 'x' });
  delete (bad.parts[3] as Partial<(typeof bad.parts)[number]>).summary;
  const { map, errors } = validate(bad);
  assert.equal(map, null);
  const text = errors.join('\n');
  assert.match(text, /version/);
  assert.match(text, /duplicate.*"web"|"web".*duplicate/i);
  assert.match(text, /parts\[2\]\.kind/);
  assert.match(text, /links\[1\]\.to: unknown part "crm"/);
  assert.match(text, /flows\[0\]\.steps\[3\]\.ref/);
  assert.match(text, /parts\[3\]\.summary/);
  assert.ok(errors.length >= 6, text);
});

test('diff reports added, removed and changed ids for parts, links and flows', async () => {
  const { diff } = await arch();
  const next = clone(SCHEDULER);
  next.parts.push({ id: 'notifier', name: 'Notifier', kind: 'service', summary: 'SMS.', paths: ['src/notify/**'] });
  next.parts[2].summary = 'Bookings, availability and payments.';
  next.links = next.links.filter((l) => l.id !== 'reminders-calendar');
  next.flows.push({ id: 'remind', name: 'Send a reminder', steps: [{ ref: 'reminders-db', note: 'Find bookings.' }] });
  assert.deepEqual(diff(SCHEDULER, next), {
    parts: { added: ['notifier'], removed: [], changed: ['api'] },
    links: { added: [], removed: ['reminders-calendar'], changed: [] },
    flows: { added: ['remind'], removed: [], changed: [] },
  });
  const fromNothing = diff(null, SCHEDULER);
  assert.equal(fromNothing.parts.added.length, 7);
});

// ---- routes ----

test('GET architecture returns the map, drift and no proposal', async () => {
  const v = await getJson('/api/projects/scheduler/architecture');
  assert.deepEqual(v.errors, []);
  assert.equal((v.map as { name: string }).name, 'scheduler');
  assert.equal(v.proposed, null);
  assert.equal(v.diff, null);
  assert.deepEqual(v.drift, { unmapped: ['scripts/stray.sh'], emptyParts: ['mailer'] });
});

test('GET architecture diffs a proposal against the current map', async () => {
  const next = clone(SCHEDULER);
  next.parts.push({ id: 'notifier', name: 'Notifier', kind: 'service', summary: 'SMS.' });
  next.links.push({ id: 'reminders-notifier', from: 'reminders', to: 'notifier', kind: 'calls', summary: 'Send SMS.' });
  await put(fx.dir, PROPOSED, json(next));
  try {
    const v = await getJson('/api/projects/scheduler/architecture');
    assert.equal((v.proposed as { parts: unknown[] }).parts.length, 8);
    assert.deepEqual(v.proposedErrors, []);
    assert.deepEqual(v.diff, {
      parts: { added: ['notifier'], removed: [], changed: [] },
      links: { added: ['reminders-notifier'], removed: [], changed: [] },
      flows: { added: [], removed: [], changed: [] },
    });
  } finally {
    execFileSync('rm', ['-f', join(fx.dir, PROPOSED)]);
  }
});

test('GET architecture reports an invalid map without drift and a missing map as null', async () => {
  const { dir } = await schedulerProject();
  const bad = clone(SCHEDULER) as Json;
  bad.parts = 'nope';
  await put(dir, MAP, json(bad));
  const { view } = await arch();
  const v = await view(dir);
  assert.equal(v.map, null);
  assert.ok(v.errors.length > 0);
  assert.equal(v.drift, null);

  execFileSync('rm', ['-f', join(dir, MAP)]);
  const none = await view(dir);
  assert.deepEqual([none.map, none.errors, none.drift], [null, [], null]);
});

test('GET architecture/history returns one entry per map commit with diffs and decisions', async () => {
  const { dir } = await schedulerProject();
  const v1 = clone(SCHEDULER);
  v1.parts = v1.parts.filter((p) => p.id !== 'reminders');
  v1.links = v1.links.filter((l) => !l.id.startsWith('reminders'));
  await put(dir, MAP, json(v1));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'Map without reminders');

  await put(dir, MAP, json(SCHEDULER));
  await put(dir, '.agentkit/project.md', '## Decisions\n\n- Reminders run as a scheduled job.\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'Add reminders job');

  const v3 = clone(SCHEDULER);
  v3.parts[1].name = 'Booking site';
  await put(dir, MAP, json(v3));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'Rename web app');

  const { history } = await arch();
  const h = (await history(dir)) as Array<Json & { diff: { parts: Json; links: Json } }>;
  assert.deepEqual(
    h.map((e) => e.subject),
    ['Initial scheduler', 'Map without reminders', 'Add reminders job', 'Rename web app'],
  );
  assert.equal((h[0].diff.parts.added as string[]).length, 7);
  assert.deepEqual(h[1].diff.parts, { added: [], removed: ['reminders'], changed: [] });
  assert.deepEqual(h[2].diff.parts, { added: ['reminders'], removed: [], changed: [] });
  assert.deepEqual(h[2].diff.links.added, ['reminders-calendar', 'reminders-db']);
  assert.deepEqual(h[2].decisions, ['Reminders run as a scheduled job.']);
  assert.deepEqual(h[3].diff.parts, { added: [], removed: [], changed: ['web'] });
  for (const e of h) assert.match(String(e.sha), /^[0-9a-f]{40}$/);
});

test('GET architecture/history over HTTP returns entries oldest first', async () => {
  const res = await fetch(`${url}/api/projects/scheduler/architecture/history`);
  assert.equal(res.status, 200);
  const h = (await res.json()) as Json[];
  assert.ok(h.length >= 1);
  assert.equal(h[0].subject, 'Initial scheduler');
});

test('GET architecture/parts/:id lists matching files and recent commits; unknown id is 404', async () => {
  await put(fx.dir, 'src/api/routes.ts', 'export const routes = 2;\n');
  git(fx.dir, 'add', '-A');
  git(fx.dir, 'commit', '-qm', 'Change API routes');
  const d = await getJson('/api/projects/scheduler/architecture/parts/api');
  assert.deepEqual(d.files, ['src/api/routes.ts', 'src/api/server.ts']);
  const commits = d.commits as Array<{ sha: string; subject: string; date: string }>;
  assert.deepEqual(
    commits.map((c) => c.subject),
    ['Change API routes', 'Initial scheduler'],
  );
  assert.equal(Array.isArray((await getJson('/api/projects/scheduler/architecture/parts/db')).files), true);
  await getJson('/api/projects/scheduler/architecture/parts/nope', 404);
});

// ---- status, kit, layout ----

test('agentkit status --json summarizes the map', async () => {
  const { dir } = await schedulerProject();
  const cli = (d: string) => spawnSync(process.execPath, [join(PKG_ROOT, 'src/cli.ts'), 'status', d, '--json'], { encoding: 'utf8' });
  await put(dir, PROPOSED, json(SCHEDULER));
  const s = JSON.parse(cli(dir).stdout) as Json;
  assert.deepEqual(s.architecture, { present: true, valid: true, proposed: true, unmapped: 1, emptyParts: 1 });

  const bare = await tmpProject('bare');
  const b = JSON.parse(cli(bare).stdout) as Json;
  assert.deepEqual(b.architecture, { present: false, valid: false, proposed: false, unmapped: 0, emptyParts: 0 });
});

test('sync renders the map workflow and ignores proposals', async () => {
  const dir = await tmpProject();
  await core.init(dir);
  assert.ok(await exists(dir, '.agentkit/workflows/map.md'));
  assert.ok(await exists(dir, '.claude/skills/map/SKILL.md'));
  assert.match(await read(dir, '.agentkit/.gitignore'), /^architecture\.proposed\.json$/m);
  const workflow = await read(dir, '.agentkit/workflows/architecture.md');
  assert.match(workflow, /architecture\.proposed\.json/);
  assert.doesNotMatch(workflow, /Do not commit the design/);
});

test('layout is deterministic, places every part without overlap, columns by kind', async () => {
  const { layout } = (await import(pathToFileURL(join(UI_DIR, 'arch-layout.js')).href)) as {
    layout: (
      m: unknown,
      o: { width: number },
    ) => { nodes: Array<{ id: string; x: number; y: number; w: number; h: number }>; edges: Array<{ id: string; points: unknown[] }> };
  };
  const a = layout(SCHEDULER, { width: 1000 });
  assert.deepEqual(layout(SCHEDULER, { width: 1000 }), a);
  assert.deepEqual(a.nodes.map((n) => n.id).sort(), SCHEDULER.parts.map((p) => p.id).sort());
  assert.deepEqual(a.edges.map((e) => e.id).sort(), SCHEDULER.links.map((l) => l.id).sort());
  for (const e of a.edges) assert.ok(e.points.length >= 2, e.id);
  for (let i = 0; i < a.nodes.length; i++) {
    for (let j = i + 1; j < a.nodes.length; j++) {
      const p = a.nodes[i];
      const q = a.nodes[j];
      const overlap = p.x < q.x + q.w && q.x < p.x + p.w && p.y < q.y + q.h && q.y < p.y + p.h;
      assert.ok(!overlap, `${p.id} overlaps ${q.id}`);
    }
  }
  const x = (id: string) => a.nodes.find((n) => n.id === id)?.x ?? Number.NaN;
  assert.ok(
    x('user') < x('web') && x('web') < x('api') && x('api') < x('reminders') && x('reminders') < x('db') && x('db') < x('calendar'),
  );
});

test("agentkit's own map is valid and has no drift", async () => {
  const { validate, view } = await arch();
  const raw = JSON.parse(await readFile(join(PKG_ROOT, MAP), 'utf8'));
  assert.deepEqual(validate(raw).errors, []);
  const v = await view(PKG_ROOT);
  assert.deepEqual(v.drift, { unmapped: [], emptyParts: [] });
  assert.ok(v.map.parts.length >= 5 && v.map.parts.length <= 30);
  assert.ok(v.map.flows.length >= 2);
});

test('the architecture view and layout scripts are served', async () => {
  for (const path of ['/views/architecture.js', '/arch-layout.js']) {
    const res = await fetch(url + path);
    assert.equal(res.status, 200, path);
    assert.match(res.headers.get('content-type') ?? '', /javascript/, path);
  }
});
