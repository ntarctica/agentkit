// File content for depChange(): from GitHub for pr-policy and pr status, from local git for pr create.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Client } from './api.ts';
import type { DepChange, Reader } from './depchange.ts';
import { depChange } from './depchange.ts';
import type { PrFile } from './policy.ts';

const notExempt = (e: unknown): DepChange => ({ exempt: [], reason: `not dependency-only: ${(e as Error).message}` });

type Content = { encoding?: string; content?: string; sha?: string };

// pr-policy and pr status: the contents API at the merge base and head of the pull.
export async function remoteDepChange(
  gh: Client,
  owner: string,
  name: string,
  pr: { base: { sha: string }; head: { sha: string } },
  files: PrFile[],
): Promise<DepChange | null> {
  const repo = `/repos/${owner}/${name}`;
  let mergeBase: Promise<string> | undefined;
  const sha = (side: 'base' | 'head') => {
    if (side === 'head') return Promise.resolve(pr.head.sha);
    mergeBase ??= gh
      .request<{ merge_base_commit?: { sha?: string } }>('GET', `${repo}/compare/${pr.base.sha}...${pr.head.sha}`)
      .then(({ data }) => {
        const s = data?.merge_base_commit?.sha;
        if (!s) throw new Error('GitHub returned no merge base');
        return s;
      });
    return mergeBase;
  };
  const decode = (data: Content | null) => {
    if (data?.encoding !== 'base64' || typeof data.content !== 'string') throw new Error('GitHub returned no file content');
    return Buffer.from(data.content, 'base64').toString('utf8');
  };
  const blob = async (id: string) => decode((await gh.request<Content>('GET', `${repo}/git/blobs/${id}`)).data);
  // The contents API returns no content over 1 MB and fails over 100 MB; the git blobs API reads both.
  const read: Reader = async (path, side) => {
    const ref = await sha(side);
    try {
      const { data } = await gh.request<Content>('GET', `${repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${ref}`);
      if (data?.encoding === 'none' && typeof data.sha === 'string') return await blob(data.sha);
      return decode(data);
    } catch (e) {
      // Only root files have their blob in the root tree; the lockfiles the audit reads are all at the root.
      if (path.includes('/')) throw e;
      const { data } = await gh.request<{ tree?: Array<{ path?: string; type?: string; sha?: string }> }>(
        'GET',
        `${repo}/git/trees/${ref}`,
      );
      const id = data?.tree?.find((t) => t.path === path && t.type === 'blob')?.sha;
      if (!id) throw e;
      return blob(id).catch(() => {
        throw e;
      });
    }
  };
  return depChange(files, read).catch(notExempt);
}

const execFileP = promisify(execFile);
const git = async (dir: string, args: string[]) => (await execFileP('git', ['-C', dir, ...args], { maxBuffer: 256 * 1024 * 1024 })).stdout;
const STATUS: Record<string, string> = { A: 'added', D: 'removed', M: 'modified' };

// Between two commits of a local repository; statuses come from git, not from `files`.
export async function gitDepChange(dir: string, from: string, to: string, files: PrFile[]): Promise<DepChange | null> {
  try {
    const status = new Map<string, string>();
    for (const line of (await git(dir, ['diff', '--name-status', '--no-renames', `${from}..${to}`])).split('\n')) {
      const [s, path] = line.split('\t');
      if (path) status.set(path, STATUS[s] ?? s);
    }
    const withStatus = files.map((f) => ({ ...f, status: status.get(f.path) }));
    return await depChange(withStatus, (path, side) => git(dir, ['show', `${side === 'base' ? from : to}:${path}`]));
  } catch (e) {
    return notExempt(e);
  }
}

// pr create: between the merge base with `baseRef` and HEAD.
export async function localDepChange(dir: string, baseRef: string, files: PrFile[]): Promise<DepChange | null> {
  try {
    return await gitDepChange(dir, (await git(dir, ['merge-base', baseRef, 'HEAD'])).trim(), 'HEAD', files);
  } catch (e) {
    return notExempt(e);
  }
}
