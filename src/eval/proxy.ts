// Registry and egress proxy for eval trials. Node built-ins only: the container sandbox mounts this file
// into the proxy container and runs it directly.
//   GET /t/<trial>/npm/<name>                    npm package document; tarball URLs point back here
//   GET /t/<trial>/npm-dl/<path>                 npm tarball
//   GET /t/<trial>/crates/config.json            sparse index config; downloads point back here
//   GET /t/<trial>/crates/<prefix>/<name>        sparse index entry
//   GET /t/<trial>/crates-dl/<name>/<ver>/download
//   CONNECT host:port                            tunnel, only to allowed hosts
// Every package lookup and refused tunnel is appended to the log as JSON: {trial, ecosystem, name, status}.
import { appendFileSync, realpathSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { connect } from 'node:net';
import { fileURLToPath } from 'node:url';

export interface ProxyOptions {
  port: number; // 0: any free port
  host?: string; // listen address; default 127.0.0.1
  logFile: string;
  upstream: { npm: string; cratesIndex: string; cratesDl: string };
  allowConnect: string[]; // "host" or "host:port"
}

export interface ProxyLogEntry {
  trial: string;
  ecosystem: 'npm' | 'cargo' | 'connect';
  name: string;
  status: number;
}

export interface RunningProxy {
  url: string;
  port: number;
  close(): Promise<void>;
}

export const DEFAULT_UPSTREAM = {
  npm: 'https://registry.npmjs.org',
  cratesIndex: 'https://index.crates.io',
  cratesDl: 'https://static.crates.io/crates',
};

const trim = (u: string) => u.replace(/\/+$/, '');
const npmPath = (name: string) => (name.startsWith('@') ? name.replaceAll('/', '%2f') : name);

export async function startProxy(opts: ProxyOptions): Promise<RunningProxy> {
  const up = { npm: trim(opts.upstream.npm), cratesIndex: trim(opts.upstream.cratesIndex), cratesDl: trim(opts.upstream.cratesDl) };
  const log = (e: ProxyLogEntry) => appendFileSync(opts.logFile, `${JSON.stringify(e)}\n`);

  const forward = async (res: ServerResponse, url: string, accept?: string) => {
    let r: Response;
    try {
      r = await fetch(url, { headers: accept ? { accept } : {} });
    } catch {
      res.writeHead(502).end('upstream unreachable');
      return { status: 502, body: null as Buffer | null, type: '' };
    }
    return { status: r.status, body: Buffer.from(await r.arrayBuffer()), type: r.headers.get('content-type') ?? '' };
  };

  const send = (res: ServerResponse, status: number, body: Buffer | string, type = 'application/octet-stream') => {
    res.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(body) });
    res.end(body);
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const raw = req.url ?? '';
    if (/^[a-z]+:\/\//i.test(raw)) {
      // Plain-HTTP forward proxying: refused; only CONNECT to allowed hosts is tunnelled.
      log({ trial: '', ecosystem: 'connect', name: raw, status: 403 });
      return send(res, 403, 'forbidden', 'text/plain');
    }
    const m = /^\/t\/([A-Za-z0-9._-]+)\/(npm|npm-dl|crates|crates-dl)\/(.+)$/.exec(raw.split('?')[0]);
    if (!m || req.method !== 'GET') return send(res, 404, 'not found', 'text/plain');
    const [, trial, route, rest] = m;
    const base = `http://${req.headers.host}/t/${trial}`;

    if (route === 'npm') {
      const name = decodeURIComponent(rest);
      const r = await forward(res, `${up.npm}/${npmPath(name)}`, req.headers.accept);
      if (r.body === null) return;
      log({ trial, ecosystem: 'npm', name, status: r.status });
      if (r.status !== 200) return send(res, r.status, r.body, r.type);
      const doc = JSON.parse(r.body.toString('utf8')) as { versions?: Record<string, { dist?: { tarball?: string } }> };
      for (const v of Object.values(doc.versions ?? {})) {
        const t = v.dist?.tarball;
        if (t?.startsWith(`${up.npm}/`)) v.dist = { ...v.dist, tarball: `${base}/npm-dl/${t.slice(up.npm.length + 1)}` };
      }
      return send(res, 200, JSON.stringify(doc), 'application/json');
    }
    if (route === 'npm-dl') {
      const r = await forward(res, `${up.npm}/${rest}`);
      if (r.body !== null) send(res, r.status, r.body, r.type);
      return;
    }
    if (route === 'crates') {
      if (rest === 'config.json') return send(res, 200, JSON.stringify({ dl: `${base}/crates-dl` }), 'application/json');
      const name = decodeURIComponent(rest.split('/').pop() ?? '');
      const r = await forward(res, `${up.cratesIndex}/${rest}`);
      if (r.body === null) return;
      log({ trial, ecosystem: 'cargo', name, status: r.status });
      return send(res, r.status, r.body, r.type || 'text/plain');
    }
    const r = await forward(res, `${up.cratesDl}/${rest}`);
    if (r.body !== null) send(res, r.status, r.body, r.type);
  };

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });

  server.on('connect', (req, socket, head) => {
    const target = req.url ?? '';
    const [host, portStr] = target.split(':');
    const port = Number(portStr || 443);
    const allowed = opts.allowConnect.some((a) => a === host || a === target);
    if (!allowed || !host || !Number.isInteger(port)) {
      log({ trial: '', ecosystem: 'connect', name: target, status: 403 });
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const upstream = connect(port, host, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    const close = () => {
      upstream.destroy();
      socket.destroy();
    };
    upstream.on('error', () => {
      if (!socket.destroyed) socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    });
    socket.on('error', close);
  });

  await new Promise<void>((resolve) => server.listen(opts.port, opts.host ?? '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

// Upstreams and allowed tunnels from the environment (tests and the container sandbox set these).
export function upstreamFromEnv(env: NodeJS.ProcessEnv = process.env): ProxyOptions['upstream'] {
  return {
    npm: env.AGENTKIT_NPM_UPSTREAM ?? DEFAULT_UPSTREAM.npm,
    cratesIndex: env.AGENTKIT_CRATES_INDEX_UPSTREAM ?? DEFAULT_UPSTREAM.cratesIndex,
    cratesDl: env.AGENTKIT_CRATES_DL_UPSTREAM ?? DEFAULT_UPSTREAM.cratesDl,
  };
}

export const allowFromEnv = (env: NodeJS.ProcessEnv = process.env): string[] =>
  (env.AGENTKIT_PROXY_ALLOW ?? 'api.anthropic.com').split(',').filter(Boolean);

// Container entry point: node proxy.ts --port 8080 --log /log/requests.jsonl
function isMain(): boolean {
  try {
    return realpathSync(process.argv[1] ?? '') === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  const arg = (name: string) => {
    const i = process.argv.indexOf(name);
    return i < 0 ? undefined : process.argv[i + 1];
  };
  const p = await startProxy({
    port: Number(arg('--port') ?? 8080),
    host: '0.0.0.0',
    logFile: arg('--log') ?? '/log/requests.jsonl',
    upstream: upstreamFromEnv(),
    allowConnect: allowFromEnv(),
  });
  console.log(`agentkit proxy listening on ${p.port}`);
}
