// Path globs for risk and UI rules: `**` (any depth, including none), `*` (within a segment), `?` (one char).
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

// The one form for every protected-path comparison: NFKC, lower case, long s and the Kelvin sign folded. A
// case-variant or lookalike name then compares equal to the name it imitates, as a case-insensitive file system
// or a careless reader would take it.
export const pathKey = (path: string): string =>
  path
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\u017f/g, 's')
    .replace(/\u212a/g, 'k');
