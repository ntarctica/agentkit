// Review findings on the "Brief and design" rule and the visuals exemption for files leaving UI paths.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { toPrFiles } from '../../src/github/index.ts';
import { evaluate } from '../../src/github/policy.ts';
import { PKG_ROOT } from '../../src/paths.ts';

const body = (design: string) =>
  `## Summary\n\nx\n\n## Risk\n\nx\n\n## Brief and design\n\n${design}\n\n## Tests and gates\n\nx\n\n## Visuals\n\nn/a\n\n## Review\n\nx\n<!-- agentkit-review {"version":1,"base":"a","head":"b","findings":[]} -->\n`;

const run = (design: string, files = [{ path: 'src/a.ts', additions: 1, deletions: 0 }]) =>
  evaluate({
    title: 'feat(x): y',
    body: body(design),
    labels: [],
    files,
    reviews: [],
    botLogin: 'bot[bot]',
    config: { risk: { high: [], maxLowLines: 400, maxLowFiles: 25 }, ui: ['ui/**'] },
  });

test('a template placeholder in angle brackets does not count as a filled field', async () => {
  const template = await readFile(join(PKG_ROOT, 'kit/github/pull_request_template.md'), 'utf8');
  const section = template.slice(
    template.indexOf('## Brief and design') + '## Brief and design'.length,
    template.indexOf('## Tests and gates'),
  );
  const onlyGoal = section.replace(/^Goal:.*$/m, 'Goal: do a thing.');
  assert.equal(run(onlyGoal).ok, false, 'template with only Goal filled');
  assert.equal(run('Goal: a.\nAlternatives: <each with why it lost>').ok, false);
  assert.equal(run('Trivial: <reason>').ok, false);
});

test('bulleted and bold field labels count', () => {
  assert.equal(run('- Goal: a.\n- Alternatives: b (c).').ok, true);
  assert.equal(run('**Goal:** a.\n**Alternatives:** b (c).').ok, true);
  assert.equal(run('* **Trivial:** typo.').ok, true);
});

test('a UI file renamed out of the UI paths does not need visuals', () => {
  const files = toPrFiles([{ filename: 'old/app.js', previous_filename: 'ui/app.js', status: 'renamed', additions: 0, deletions: 0 }]);
  assert.equal(run('Goal: a.\nAlternatives: b (c).', files).ok, true);
});
