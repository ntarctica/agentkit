// Managed by agentkit. Do not edit.
// The base the audit compares against: AGENTKIT_BASE when set, else the merge base of HEAD and origin/main.
// Changed: a lockfile name@version absent from the base lockfile. In use: versions in the base lockfile.
import { execFileSync } from 'node:child_process';
import { posix } from 'node:path';

function git(root: string, args: string[]): string | null {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 256 * 1024 * 1024 });
  } catch {
    return null;
  }
}

// The base commit, or null when there is none (no repository, no origin/main, no common history).
// Throws when AGENTKIT_BASE is set but does not name a commit.
export function baseRev(root: string): string | null {
  const env = process.env.AGENTKIT_BASE;
  if (env !== undefined && env !== '') {
    const rev = git(root, ['rev-parse', '--verify', '--quiet', `${env}^{commit}`]);
    if (rev === null) throw new Error(`AGENTKIT_BASE ${env}: not a commit in this repository`);
    return rev.trim();
  }
  return git(root, ['merge-base', 'HEAD', 'origin/main'])?.trim() || null;
}

// A file at the base commit, relative to `root`. Null when absent.
export function baseFile(root: string, rev: string | null, rel: string): string | null {
  if (rev === null) return null;
  return git(root, ['show', `${rev}:./${rel}`]);
}

// Files whose change can change what gets installed.
export function dependencyFile(rel: string): boolean {
  const parts = rel.split('/');
  if (parts.includes('node_modules')) return false;
  const name = parts[parts.length - 1];
  if (['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'Cargo.toml', 'Cargo.lock', '.npmrc'].includes(name)) return true;
  if (rel === '.agentkit/deps.json') return true;
  return parts.length >= 2 && parts[parts.length - 2] === '.cargo' && (name === 'config' || name === 'config.toml');
}

// Dependency files that differ from the base, tracked or untracked. All of them when there is no base.
export function changedDependencyFiles(root: string, rev: string | null): string[] | 'all' {
  if (rev === null) return 'all';
  const diff = git(root, ['diff', '--name-only', '--relative', rev, '--']);
  const untracked = git(root, ['ls-files', '--others', '--exclude-standard']);
  if (diff === null || untracked === null) return 'all';
  const files = `${diff}\n${untracked}`
    .split('\n')
    .map((f) => posix.normalize(f.trim()))
    .filter((f) => f && f !== '.');
  return [...new Set(files.filter(dependencyFile))].sort();
}
