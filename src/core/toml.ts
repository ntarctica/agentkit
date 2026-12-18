// Copy of kit/bin/toml.ts for the CLI: the build compiles src/ alone and kit/bin must stay standalone.
// test/core/build.test.ts keeps the two identical.
// TOML parser for Cargo.toml and Cargo.lock. Covers comments, tables, arrays of tables, dotted and
// quoted keys, basic/literal/multi-line strings, numbers, booleans, arrays and inline tables.
// Dates and times are returned as strings. Anything else is a TomlError.

export type TomlValue = string | number | boolean | TomlValue[] | TomlTable;
export interface TomlTable {
  [key: string]: TomlValue;
}

export class TomlError extends Error {}

const isTable = (v: TomlValue | undefined): v is TomlTable => typeof v === 'object' && v !== null && !Array.isArray(v);
// Tables have no prototype: a key such as __proto__, constructor or toString is an ordinary own key, and a
// [__proto__] header cannot reach Object.prototype.
const newTable = (): TomlTable => Object.create(null) as TomlTable;
const BARE = /[A-Za-z0-9_-]/;

export function parseToml(src: string): TomlTable {
  let i = 0;
  const root = newTable();
  let current = root;

  const line = () => src.slice(0, i).split('\n').length;
  const fail = (msg: string): never => {
    throw new TomlError(`line ${line()}: ${msg}`);
  };
  const ws = () => {
    while (src[i] === ' ' || src[i] === '\t') i++;
  };
  const comment = () => {
    if (src[i] === '#') while (i < src.length && src[i] !== '\n') i++;
  };
  // Whitespace, newlines and comments (inside arrays and between statements).
  const blank = () => {
    for (;;) {
      ws();
      comment();
      if (src[i] === '\n') i++;
      else if (src[i] === '\r' && src[i + 1] === '\n') i += 2;
      else return;
    }
  };
  const endOfLine = () => {
    ws();
    comment();
    if (i >= src.length) return;
    if (src[i] === '\n') i++;
    else if (src[i] === '\r' && src[i + 1] === '\n') i += 2;
    else fail(`unexpected "${src[i]}"`);
  };

  const escapeSeq = (): string => {
    const c = src[i++];
    const map: Record<string, string> = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\', e: '\x1b' };
    if (Object.hasOwn(map, c)) return map[c];
    if (c === 'u' || c === 'U') {
      const len = c === 'u' ? 4 : 8;
      const hex = src.slice(i, i + len);
      if (!/^[0-9A-Fa-f]+$/.test(hex) || hex.length !== len) fail('bad unicode escape');
      i += len;
      return String.fromCodePoint(Number.parseInt(hex, 16));
    }
    return fail(`bad escape "\\${c}"`);
  };

  const basicString = (): string => {
    i++;
    let out = '';
    while (src[i] !== '"') {
      if (i >= src.length || src[i] === '\n') fail('unterminated string');
      if (src[i] === '\\') {
        i++;
        out += escapeSeq();
      } else out += src[i++];
    }
    i++;
    return out;
  };

  const literalString = (): string => {
    const end = src.indexOf("'", i + 1);
    const nl = src.indexOf('\n', i + 1);
    if (end < 0 || (nl >= 0 && nl < end)) fail('unterminated string');
    const out = src.slice(i + 1, end);
    i = end + 1;
    return out;
  };

  const multiline = (quote: '"' | "'"): string => {
    const delim = quote.repeat(3);
    i += 3;
    if (src[i] === '\n') i++;
    else if (src[i] === '\r' && src[i + 1] === '\n') i += 2;
    let out = '';
    for (;;) {
      if (i >= src.length) fail('unterminated multi-line string');
      if (src.startsWith(delim, i)) {
        // Up to two quotes may sit directly before the closing delimiter.
        let extra = 0;
        while (src[i + 3 + extra] === quote && extra < 2) extra++;
        out += quote.repeat(extra);
        i += 3 + extra;
        return out;
      }
      if (quote === '"' && src[i] === '\\') {
        i++;
        // Line-ending backslash trims the newline and following whitespace.
        let j = i;
        while (src[j] === ' ' || src[j] === '\t') j++;
        if (src[j] === '\n' || (src[j] === '\r' && src[j + 1] === '\n')) {
          i = j;
          while (src[i] === ' ' || src[i] === '\t' || src[i] === '\n' || src[i] === '\r') i++;
          continue;
        }
        out += escapeSeq();
        continue;
      }
      out += src[i++];
    }
  };

  const keySegment = (): string => {
    if (src[i] === '"') return basicString();
    if (src[i] === "'") return literalString();
    const start = i;
    while (i < src.length && BARE.test(src[i])) i++;
    if (i === start) fail('expected a key');
    return src.slice(start, i);
  };

  const keyPath = (): string[] => {
    const path = [keySegment()];
    for (;;) {
      ws();
      if (src[i] !== '.') return path;
      i++;
      ws();
      path.push(keySegment());
    }
  };

  const scalar = (): string | number | boolean => {
    const start = i;
    while (i < src.length && /[0-9A-Za-z_:+.-]/.test(src[i])) i++;
    let tok = src.slice(start, i);
    if (tok === '') fail(`expected a value, found "${src[i] ?? 'end of file'}"`);
    if (tok === 'true') return true;
    if (tok === 'false') return false;
    if (/^\d{4}-\d{2}-\d{2}/.test(tok) || /^\d{2}:\d{2}/.test(tok)) {
      // Date-time with a space separator: "1979-05-27 07:32:00".
      if (/^\d{4}-\d{2}-\d{2}$/.test(tok) && src[i] === ' ' && /\d{2}:\d{2}/.test(src.slice(i + 1, i + 6))) {
        i++;
        const t = i;
        while (i < src.length && /[0-9:.+Z-]/.test(src[i])) i++;
        tok += ` ${src.slice(t, i)}`;
      }
      return tok;
    }
    if (/^[+-]?(inf|nan)$/.test(tok)) return tok.endsWith('inf') ? (tok.startsWith('-') ? -Infinity : Infinity) : Number.NaN;
    const n = Number(tok.replace(/_/g, ''));
    if (Number.isNaN(n)) fail(`invalid value "${tok}"`);
    return n;
  };

  const value = (): TomlValue => {
    if (src.startsWith('"""', i)) return multiline('"');
    if (src.startsWith("'''", i)) return multiline("'");
    if (src[i] === '"') return basicString();
    if (src[i] === "'") return literalString();
    if (src[i] === '[') {
      i++;
      const arr: TomlValue[] = [];
      for (;;) {
        blank();
        if (src[i] === ']') {
          i++;
          return arr;
        }
        arr.push(value());
        blank();
        if (src[i] === ',') i++;
        else if (src[i] !== ']') fail('expected "," or "]" in array');
      }
    }
    if (src[i] === '{') {
      i++;
      const table = newTable();
      blank();
      if (src[i] === '}') {
        i++;
        return table;
      }
      for (;;) {
        blank();
        const path = keyPath();
        ws();
        if (src[i] !== '=') fail('expected "=" in inline table');
        i++;
        ws();
        assign(table, path, value());
        blank();
        if (src[i] === ',') {
          i++;
          blank();
          if (src[i] === '}') {
            i++;
            return table;
          }
        } else if (src[i] === '}') {
          i++;
          return table;
        } else fail('expected "," or "}" in inline table');
      }
    }
    return scalar();
  };

  function descend(table: TomlTable, path: string[]): TomlTable {
    let t = table;
    for (const seg of path) {
      const v = t[seg];
      if (v === undefined) t = t[seg] = newTable();
      else if (isTable(v)) t = v;
      else if (Array.isArray(v) && isTable(v[v.length - 1])) t = v[v.length - 1] as TomlTable;
      else fail(`key "${seg}" is not a table`);
    }
    return t;
  }

  function assign(table: TomlTable, path: string[], v: TomlValue): void {
    const t = descend(table, path.slice(0, -1));
    const last = path[path.length - 1];
    if (Object.hasOwn(t, last)) fail(`duplicate key "${path.join('.')}"`);
    t[last] = v;
  }

  for (;;) {
    blank();
    if (i >= src.length) return root;
    if (src[i] === '[') {
      const array = src[i + 1] === '[';
      i += array ? 2 : 1;
      ws();
      const path = keyPath();
      ws();
      if (!src.startsWith(array ? ']]' : ']', i)) fail(`expected "${array ? ']]' : ']'}"`);
      i += array ? 2 : 1;
      if (array) {
        const parent = descend(root, path.slice(0, -1));
        const last = path[path.length - 1];
        const existing = parent[last];
        if (existing !== undefined && !Array.isArray(existing)) fail(`key "${path.join('.')}" is not an array of tables`);
        const list: TomlValue[] = (existing as TomlValue[] | undefined) ?? [];
        parent[last] = list;
        const t = newTable();
        list.push(t);
        current = t;
      } else {
        current = descend(root, path);
      }
      endOfLine();
      continue;
    }
    const path = keyPath();
    ws();
    if (src[i] !== '=') fail('expected "="');
    i++;
    ws();
    assign(current, path, value());
    endOfLine();
  }
}
