// Path matching for the risk tier and yolo: every protected list and risk.high match whatever the letter case, and
// a non-ASCII path whose NFKC form names a protected path, a manifest or a lockfile counts as that path.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CONFIG, evaluate, SELF_HOSTED_PROTECTED } from '../../src/github/policy.ts';

const NOW = new Date('2026-12-01T12:00:00Z');
const BODY = `## Summary\n\nx\n\n## Risk\n\nx\n\n## Brief and design\n\nTrivial: x\n\n## Tests and gates\n\nx\n\n## Visuals\n\nn/a\n\n## Review\n\nx\n<!-- agentkit-review {"version":1,"base":"a","head":"b","findings":[]} -->\n`;

function verdict(path: string, opts: { high?: string[]; keep?: string[]; labels?: string[] } = {}) {
  return evaluate({
    title: 'feat(x): y',
    body: BODY,
    labels: opts.labels ?? [],
    files: [{ path, additions: 1, deletions: 0, status: 'modified' }],
    reviews: [],
    botLogin: 'bot[bot]',
    config: { risk: { ...DEFAULT_CONFIG.risk, high: opts.high ?? [] }, ui: [], yolo: { keep: opts.keep ?? [] } },
    yoloUntil: '2026-12-05',
    now: NOW,
  });
}

// A high-risk PR (labelled) that touches the path still waits for a person in yolo mode.
const protectedUnderYolo = (path: string, opts: { keep?: string[] } = {}) => {
  const r = verdict(path, { ...opts, labels: ['risk:high'] });
  assert.equal(r.merge, 'human', `${path} must wait for a person in yolo mode`);
  assert.equal(verdict('docs/notes.md', { ...opts, labels: ['risk:high'] }).merge, 'auto');
};
// ALWAYS_HIGH: high risk without any risk.high pattern, and protected in yolo mode.
const alwaysHigh = (path: string) => {
  assert.equal(verdict(path).tier, 'high', path);
  protectedUnderYolo(path);
};

test('paths: lookalike names in NFKC form match protected paths, manifests and lockfiles', () => {
  const lookalikes = [
    '.ａgentkit/pr.json', // fullwidth a
    'verbſ/check', // long s
    '.github/ｗorkflows/ci.yml', // fullwidth w
    '.\uff4epmrc', // fullwidth n
    'miｓe.toml', // fullwidth s
  ];
  for (const path of lookalikes) protectedUnderYolo(path);
  for (const path of ['.ｎpmrc', 'miｓe.toml', '.ａgentkit/pr.json']) alwaysHigh(path);
  for (const path of ['pacKage.json', 'web/pacKage.json', 'Cargo.locK', 'web/ｃargo.lock', 'Cargo.tomｌ']) {
    assert.equal(verdict(path).tier, 'high', path);
  }
  assert.equal(verdict('src/café.ts').tier, 'low', 'a non-ASCII path that names nothing protected');
});

test('paths: protected lists, yolo.keep and risk.high match whatever the letter case', () => {
  for (const path of ['VERBS/check', '.Claude/settings.json', 'agents.md', '.GitHub/Workflows/ci.yml', '.AGENTKIT/PR.JSON', 'Mise.toml']) {
    protectedUnderYolo(path);
  }
  for (const path of ['.AGENTKIT/PR.JSON', 'Mise.toml', '.Config/Mise/x.toml']) alwaysHigh(path);
  protectedUnderYolo('SRC/cli.ts', { keep: SELF_HOSTED_PROTECTED });
  protectedUnderYolo('Package-Lock.json', { keep: SELF_HOSTED_PROTECTED });
  protectedUnderYolo('Src/Payments/charge.ts', { keep: ['src/payments/**'] });
  const r = verdict('INFRA/main.tf', { high: ['infra/**'] });
  assert.equal(r.tier, 'high', r.reasons.join('; '));
  assert.equal(r.merge, 'auto', 'risk.high alone does not hold a yolo merge');
});

test('paths: mise configuration the pr-policy job loads is protected and always high risk', () => {
  const mise = [
    'mise.toml',
    '.mise.toml',
    'mise.local.toml',
    '.mise.dev.toml',
    'mise',
    'mise/config.toml',
    '.mise',
    '.mise/config.toml',
    '.config/mise.toml',
    '.config/mise.local.toml',
    '.config/mise',
    '.config/mise/conf.d/node.toml',
    '.tool-versions',
  ];
  for (const path of mise) alwaysHigh(path);
  assert.equal(verdict('docs/mise.md').tier, 'low');
});
