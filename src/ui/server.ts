import { createReadStream } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';
import type { AgentSpec, ArchApi, CoreApi, EvalApi, RunMeta, TrialRecord } from '../types.ts';

export interface HandlerDeps {
  core: CoreApi;
  evals: EvalApi;
  root: string;
  evalsDir: string;
  uiDir: string;
  // Defaults to parseAgent from ../eval/agents.ts, loaded on first use.
  parseAgent?: (spec: string) => AgentSpec;
  // Defaults to ../arch/index.ts, loaded on first use.
  arch?: ArchApi;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const MAX_BODY = 1 << 20;

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
    'cache-control': 'no-store',
  });
  res.end(data);
}

function sendText(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}

function hostName(host: string): string {
  return host.replace(/:\d+$/, '').toLowerCase();
}

// The server has no auth. Refuse requests addressed to a non-loopback name (DNS rebinding)
// and state-changing requests issued by another origin (CSRF from a visited page).
function checkOrigin(req: IncomingMessage): void {
  const host = req.headers.host;
  if (!host || !LOCAL_HOSTS.has(hostName(host))) throw new HttpError(403, 'host not allowed');
  const origin = req.headers.origin;
  if (req.method !== 'GET' && req.method !== 'HEAD' && origin !== undefined) {
    let originHost = '';
    try {
      originHost = new URL(origin).host;
    } catch {}
    if (originHost !== host) throw new HttpError(403, 'cross-origin request rejected');
  }
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, 'body too large');
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid JSON body');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new HttpError(400, 'body must be a JSON object');
  return parsed as Record<string, unknown>;
}

function isSegment(s: string): boolean {
  return s.length > 0 && s !== '.' && s !== '..' && !/[/\\\0]/.test(s);
}

function within(base: string, target: string): boolean {
  return target === base || target.startsWith(base.endsWith(sep) ? base : base + sep);
}

// Resolves `rel` under `base`, following symlinks, and returns the file path only if it stays inside.
async function confinedFile(base: string, rel: string): Promise<string | null> {
  if (rel.includes('\0')) return null;
  const lexical = resolve(base, rel);
  if (!within(resolve(base), lexical)) return null;
  try {
    const [realBase, real] = await Promise.all([realpath(base), realpath(lexical)]);
    if (!within(realBase, real)) return null;
    return (await stat(real)).isFile() ? real : null;
  } catch {
    return null;
  }
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

function notFoundOr500(e: unknown): HttpError {
  if (e instanceof HttpError) return e;
  const code = (e as NodeJS.ErrnoException)?.code;
  const message = e instanceof Error ? e.message : String(e);
  return new HttpError(code === 'ENOENT' || code === 'ENOTDIR' ? 404 : 500, message);
}

export function createHandler(deps: HandlerDeps): (req: IncomingMessage, res: ServerResponse) => void {
  const { core, evals, root, evalsDir, uiDir } = deps;
  const clients = new Set<ServerResponse>();
  let busy = false;
  let parseAgent = deps.parseAgent;
  let arch = deps.arch;
  const archApi = async (): Promise<ArchApi> => {
    arch ??= (await import('../arch/index.ts')) as ArchApi;
    return arch;
  };

  function broadcast(event: string, data: unknown): void {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const c of clients) c.write(frame);
  }

  async function projectDir(name: string): Promise<string> {
    if (!isSegment(name)) throw new HttpError(404, 'project not found');
    const dir = join(root, name);
    const st = await stat(dir).catch(() => null);
    if (!st?.isDirectory()) throw new HttpError(404, 'project not found');
    return dir;
  }

  async function serveStatic(segments: string[], res: ServerResponse, head: boolean): Promise<void> {
    const rel = segments.length === 0 || (segments.length === 1 && segments[0] === '') ? 'index.html' : segments.join('/');
    if (segments.some((s) => s === '..' || /[\\\0]/.test(s))) throw new HttpError(403, 'forbidden');
    if (segments.some((s) => s.startsWith('.'))) throw new HttpError(404, 'not found');
    const file = await confinedFile(uiDir, rel);
    if (!file) throw new HttpError(404, 'not found');
    const { size } = await stat(file);
    res.writeHead(200, {
      'content-type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
      'content-length': size,
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
    });
    if (head) res.end();
    else createReadStream(file).pipe(res);
  }

  function openEvents(req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
    });
    res.write(`event: status\ndata: ${JSON.stringify({ busy })}\n\n`);
    clients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    ping.unref();
    req.on('close', () => {
      clearInterval(ping);
      clients.delete(res);
    });
  }

  async function startRun(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJsonBody(req);
    const { agents, configs, trials, taskIds, sandbox, suite } = body;
    if (sandbox !== undefined && sandbox !== 'container' && sandbox !== 'host') throw new HttpError(400, 'sandbox: "container" or "host"');
    if (suite !== undefined && typeof suite !== 'string') throw new HttpError(400, 'suite: string expected');
    if (!isStringArray(agents) || agents.length === 0) throw new HttpError(400, 'agents: non-empty string[] required');
    if (!isStringArray(configs) || configs.length === 0) throw new HttpError(400, 'configs: non-empty string[] required');
    if (typeof trials !== 'number' || !Number.isInteger(trials) || trials < 1 || trials > 1000) {
      throw new HttpError(400, 'trials: integer 1..1000 required');
    }
    if (taskIds !== undefined && !isStringArray(taskIds)) throw new HttpError(400, 'taskIds: string[] expected');
    if (busy) throw new HttpError(409, 'an eval run is already in progress');
    // Claim the slot before the first await so two concurrent POSTs cannot both pass the check.
    busy = true;
    let specs: AgentSpec[];
    try {
      parseAgent ??= ((await import('../eval/agents.ts')) as { parseAgent: (s: string) => AgentSpec }).parseAgent;
      const parse = parseAgent;
      specs = agents.map((a) => parse(a.trim()));
    } catch (e) {
      busy = false;
      throw new HttpError(400, e instanceof Error ? e.message : String(e));
    }
    let run: Promise<RunMeta>;
    try {
      run = evals.runEval({
        evalsDir,
        sandbox: sandbox ?? 'container',
        suite,
        taskIds: taskIds?.length ? taskIds : undefined,
        agents: specs,
        configs,
        trials,
        onRecord: (r: TrialRecord) => broadcast('record', r),
      });
    } catch (e) {
      busy = false;
      throw e;
    }
    run
      .then(
        (meta) => broadcast('run-finished', meta),
        (e: unknown) => broadcast('run-failed', { error: e instanceof Error ? e.message : String(e) }),
      )
      .finally(() => {
        busy = false;
      });
    broadcast('status', { busy: true });
    sendJson(res, 202, { started: true });
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    checkOrigin(req);
    const method = req.method ?? 'GET';
    const rawUrl = req.url ?? '/';
    const q = rawUrl.indexOf('?');
    const rawPath = q === -1 ? rawUrl : rawUrl.slice(0, q);
    const query = new URLSearchParams(q === -1 ? '' : rawUrl.slice(q + 1));
    if (!rawPath.startsWith('/')) throw new HttpError(400, 'bad request path');
    // Split before decoding so an encoded slash stays inside its segment and is rejected by isSegment.
    let seg: string[];
    try {
      seg = rawPath.slice(1).split('/').map(decodeURIComponent);
    } catch {
      throw new HttpError(400, 'malformed path encoding');
    }
    const isGet = method === 'GET' || method === 'HEAD';

    if (seg[0] !== 'api') {
      if (!isGet) throw new HttpError(405, 'method not allowed');
      return serveStatic(seg, res, method === 'HEAD');
    }

    const [, a, b, c, d] = seg;
    const n = seg.length;

    if (a === 'projects') {
      if (n === 2 && isGet) return sendJson(res, 200, await core.discoverProjects(root));
      if (n === 3 && isGet) return sendJson(res, 200, await core.status(await projectDir(b)));
      if (n === 4 && (c === 'sync' || c === 'init')) {
        if (method !== 'POST') throw new HttpError(405, 'method not allowed');
        const dir = await projectDir(b);
        const body = await readJsonBody(req);
        if (c === 'init') return sendJson(res, 200, await core.init(dir));
        return sendJson(res, 200, await core.sync(dir, { force: body.force === true }));
      }
      if (c === 'architecture' && isGet) {
        const dir = await projectDir(b);
        const api = await archApi();
        if (n === 4) return sendJson(res, 200, await api.view(dir));
        if (n === 5 && d === 'history') return sendJson(res, 200, await api.history(dir));
        if (n === 6 && d === 'parts') {
          const detail = await api.partDetail(dir, seg[5]);
          if (!detail) throw new HttpError(404, `part "${seg[5]}" not found`);
          return sendJson(res, 200, detail);
        }
      }
    }

    if (a === 'events' && n === 2 && isGet) return openEvents(req, res);

    if (a === 'evals') {
      if (b === 'tasks' && n === 3 && isGet) return sendJson(res, 200, await evals.listTasks(evalsDir));
      if (b === 'runs' && n === 3) {
        if (isGet) return sendJson(res, 200, await evals.listRuns(evalsDir));
        if (method === 'POST') return startRun(req, res);
        throw new HttpError(405, 'method not allowed');
      }
      if (b === 'runs' && (n === 4 || (n === 5 && d === 'transcript')) && isGet) {
        if (!isSegment(c)) throw new HttpError(404, 'run not found');
        if (n === 5) {
          const rel = query.get('path');
          if (!rel) throw new HttpError(400, 'path query parameter required');
          const file = await confinedFile(join(evalsDir, 'results', c), rel);
          if (!file) throw new HttpError(404, 'transcript not found');
          return sendText(res, 200, await readFile(file, 'utf8'));
        }
        const kRaw = query.get('k');
        const k = kRaw === null ? 3 : Number(kRaw);
        if (!Number.isInteger(k) || k < 1 || k > 100) throw new HttpError(400, 'k: integer 1..100 required');
        const { meta, records } = await evals.loadRun(evalsDir, c).catch((e: unknown) => {
          throw notFoundOr500(e);
        });
        return sendJson(res, 200, { meta, records, report: evals.report(records, k) });
      }
    }

    throw new HttpError(404, 'not found');
  }

  return (req, res) => {
    route(req, res).catch((e: unknown) => {
      const status = e instanceof HttpError ? e.status : 500;
      const message = e instanceof Error ? e.message : String(e);
      if (res.headersSent) res.end();
      else sendJson(res, status, { error: message });
    });
  };
}

export async function serve(opts: { root: string; evalsDir: string; port: number }): Promise<void> {
  const [core, evals, { UI_DIR }] = await Promise.all([import('../core/index.ts'), import('../eval/index.ts'), import('../paths.ts')]);
  const handler = createHandler({ core, evals, root: opts.root, evalsDir: opts.evalsDir, uiDir: UI_DIR });
  const server = createServer(handler);
  await new Promise<void>((done, fail) => {
    server.once('error', fail);
    server.listen(opts.port, '127.0.0.1', () => {
      const addr = server.address();
      const port = addr && typeof addr === 'object' ? addr.port : opts.port;
      console.log(`agentkit ui: http://127.0.0.1:${port}`);
      done();
    });
  });
}
