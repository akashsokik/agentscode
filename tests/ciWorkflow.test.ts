import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

// ACH-173: .github/workflows/ci.yml runs typecheck and tests on Linux for every push to main and every
// pull request, with release.yml's check steps, so a Linux-only failure shows before a tag does.

const read = (p: string) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const ci = read('.github/workflows/ci.yml');
const release = read('.github/workflows/release.yml');
/** A workflow's check job, its actions and runs (the release's tag ref aside), up to the blank line that ends it. */
const steps = (workflow: string) => {
  const at = workflow.indexOf('name: typecheck and test');
  const end = workflow.indexOf('\n\n', at);
  const job = workflow.slice(at, end < 0 ? undefined : end);
  return [...job.matchAll(/^\s+(?:- )?(uses: .+|node-version: .+|cache: .+|run: .+)$/gm)].map(m => m[1].trim());
};

test('ci runs on every push to main and every pull request, and a newer run cancels the one it replaces', () => {
  assert.match(ci, /^on:\n  push:\n    branches:\n      - main\n  pull_request:\n/m);
  assert.doesNotMatch(ci, /tags:/, 'tags are release.yml\'s');
  assert.match(ci, /^concurrency:\n  group: ci-\$\{\{ github\.event\.pull_request\.number \|\| github\.ref \}\}\n  cancel-in-progress: true$/m);
  assert.match(ci, /^permissions:\n  contents: read$/m);
  assert.match(ci, /runs-on: ubuntu-latest/);
});

test('its steps are release.yml\'s check job: the same pinned actions, Node 24, npm ci, typecheck and test', () => {
  assert.deepEqual(steps(ci), steps(release));
  assert.deepEqual(steps(ci), [
    'uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4',
    'uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4',
    'node-version: ${{ env.NODE_VERSION }}', 'cache: npm', 'run: npm ci', 'run: npm run typecheck', 'run: npm test',
  ]);
  for (const workflow of [ci, release]) assert.match(workflow, /NODE_VERSION: "24"/);
});
