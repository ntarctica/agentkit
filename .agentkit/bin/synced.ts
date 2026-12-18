// Managed by agentkit. Do not edit.
// Exit 1 when the files that managed output is rendered from changed after the last `agentkit sync`.
// The lock records their fingerprint, so this needs no agentkit install and cannot disagree with its version.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
// Keep in step with src/core/lock.ts in agentkit.
const INPUTS = ['.agentkit/project.md', '.agentkit/config.json', '.agentkit/pr.json', '.agentkit/overlays/claude.md'];

function read(rel: string): string | null {
  try {
    return readFileSync(join(ROOT, rel), 'utf8');
  } catch {
    return null;
  }
}

const lock = read('.agentkit/lock.json');
let recorded: unknown;
try {
  recorded = lock === null ? undefined : (JSON.parse(lock) as { inputs?: unknown }).inputs;
} catch {
  recorded = undefined;
}
const now = createHash('sha256')
  .update(JSON.stringify(INPUTS.map((p) => [p, read(p)])))
  .digest('hex');
if (typeof recorded !== 'string') {
  // A lock written before fingerprints existed: nothing to compare until the next sync.
  console.log('synced: no fingerprint in .agentkit/lock.json; run `agentkit sync` to record one');
} else if (recorded !== now) {
  console.error(`synced: ${INPUTS.join(', ')} changed since the last sync; run \`agentkit sync\` and commit the result`);
  process.exitCode = 1;
} else {
  console.log('synced: ok');
}
