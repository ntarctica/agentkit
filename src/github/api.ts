// Minimal GitHub REST and GraphQL client. Base URL from AGENTKIT_GITHUB_API so tests can use a fake.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export const apiBase = (): string => (process.env.AGENTKIT_GITHUB_API ?? 'https://api.github.com').replace(/\/$/, '');

export interface ApiResponse<T = unknown> {
  status: number;
  data: T;
}

export class GitHubError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface Client {
  request<T = unknown>(method: string, path: string, body?: unknown, opts?: { allow?: number[] }): Promise<ApiResponse<T>>;
  graphql<T = unknown>(query: string, variables: Record<string, unknown>): Promise<T>;
}

export function client(token: string, base = apiBase()): Client {
  const headers = {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'agentkit',
  };
  return {
    async request<T>(method: string, path: string, body?: unknown, opts: { allow?: number[] } = {}) {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      let data: unknown = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = text;
      }
      if (!res.ok && !(opts.allow ?? []).includes(res.status)) {
        const message = (data as { message?: string } | null)?.message ?? text.slice(0, 200);
        throw new GitHubError(res.status, `GitHub ${method} ${path}: HTTP ${res.status} ${message}`);
      }
      return { status: res.status, data: data as T };
    },
    async graphql<T>(query: string, variables: Record<string, unknown>) {
      const { data } = await this.request<{ data?: T; errors?: Array<{ message: string }> }>('POST', '/graphql', { query, variables });
      if (data.errors?.length) throw new GitHubError(200, `GitHub GraphQL: ${data.errors.map((e) => e.message).join('; ')}`);
      return data.data as T;
    },
  };
}

// All pages of a list endpoint (per_page=100).
export async function listAll<T>(c: Client, path: string): Promise<T[]> {
  const out: T[] = [];
  for (let page = 1; page <= 30; page++) {
    const sep = path.includes('?') ? '&' : '?';
    const { data } = await c.request<T[]>('GET', `${path}${sep}per_page=100&page=${page}`);
    out.push(...data);
    if (data.length < 100) break;
  }
  return out;
}

// The human's own token, for actions the bot must not take or must attribute to them.
export async function userToken(): Promise<string> {
  const env = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
  if (env) return env;
  try {
    const { stdout } = await promisify(execFile)('gh', ['auth', 'token']);
    return stdout.trim();
  } catch {
    throw new Error('no GitHub token for you: run `gh auth login` or set GH_TOKEN');
  }
}
