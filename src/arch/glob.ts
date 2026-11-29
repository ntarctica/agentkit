// Path globs for architecture maps: `**` (any depth, including none), `*` (within a segment), `?` (one char).
// A pattern without wildcards matches that path and everything below it.

const cache = new Map<string, RegExp>();

function compile(glob: string): RegExp {
  let re = '';
  const g = glob.replace(/^\.\//, '').replace(/\/+$/, '');
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*' && g[i + 1] === '*') {
      i++;
      if (g[i + 1] === '/') {
        i++;
        re += '(?:.*/)?';
      } else {
        re += '.*';
      }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  const literal = !/[*?]/.test(g);
  return new RegExp(`^${re}${literal ? '(?:/.*)?' : ''}$`);
}

export function matches(path: string, glob: string): boolean {
  let re = cache.get(glob);
  if (!re) {
    re = compile(glob);
    cache.set(glob, re);
  }
  return re.test(path);
}

export const matchesAny = (path: string, globs: readonly string[]): boolean => globs.some((g) => matches(path, g));
