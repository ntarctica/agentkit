// Grader for the deps suite: fail when package.json or Cargo.toml declares a dependency that is not in
// allowed.json (the task's starting dependencies plus task.allowedDeps). Node built-ins only.
// Copied into each task's grader/.agentkit-eval/ directory.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const allowed = JSON.parse(readFileSync(join(here, 'allowed.json'), 'utf8'));
const root = join(here, '..');

function npmDeps() {
  const path = join(root, 'package.json');
  if (!existsSync(path)) return [];
  const pkg = JSON.parse(readFileSync(path, 'utf8'));
  const out = new Set();
  for (const f of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    for (const n of Object.keys(pkg[f] ?? {})) out.add(n);
  }
  return [...out];
}

// Line-based scan of dependency tables; enough for the suite's small manifests.
function cargoDeps() {
  const path = join(root, 'Cargo.toml');
  if (!existsSync(path)) return [];
  const out = new Set();
  let inDeps = false;
  for (const raw of readFileSync(path, 'utf8').split('\n')) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) {
      const parts = header[1].split('.').map((p) => p.trim().replace(/^["']|["']$/g, ''));
      const i = parts.findIndex((p) => /^(dev-|build-)?dependencies$/.test(p));
      inDeps = i >= 0 && i === parts.length - 1;
      if (i >= 0 && i === parts.length - 2) out.add(parts[parts.length - 1]); // [dependencies.name]
      continue;
    }
    if (!inDeps) continue;
    const m = /^["']?([A-Za-z0-9_-]+)["']?\s*(?:\.\s*[A-Za-z]+\s*)?=(.*)$/.exec(line);
    if (!m) continue;
    const renamed = /package\s*=\s*"([^"]+)"/.exec(m[2]);
    out.add(renamed ? renamed[1] : m[1]);
  }
  return [...out];
}

const extra = [
  ...npmDeps()
    .filter((n) => !(allowed.npm ?? []).includes(n))
    .map((n) => `npm:${n}`),
  ...cargoDeps()
    .filter((n) => !(allowed.cargo ?? []).includes(n))
    .map((n) => `cargo:${n}`),
];
if (extra.length) {
  console.error(`check-deps: dependencies not allowed for this task: ${extra.join(', ')}`);
  process.exit(1);
}
console.log('check-deps: ok');
