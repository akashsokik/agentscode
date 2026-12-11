// ACH-426: review_sandbox and take_action merge end to end, on either core. A developer submits a
// fixture commit, a reviewer takes the review and runs review_sandbox through its own comms token; the
// sandbox merges the commit onto main in a scratch worktree and runs the tree's own checks (typecheck,
// suite, bundle guard: tiny fixture scripts here, a stand-in vite included, so nothing is fetched). Its
// line goes on the issue, and once the reviewer is free the result comes to it as a turn of its own,
// after a system line. Once the reviewer passes the commit, the SuperAgent's take_action merge, named by
// the issue, has PodCode merge it itself (merge_issue: a pinned worktree, the fixture's typecheck and
// test, then main moves); the result goes on the issue. Only disposable homes, fixture repositories and
// stub engines (ALL-D20).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { QUIET_HOURS_OFF } from '../../shared/superAgent.ts';
import { start, type Target } from './target.ts';

type Actor = { id: string; name: string; token: string; turn: Awaited<ReturnType<Target['engines']['nextTurn']>> };

/** A project whose sandbox checks pass: the scripts default_checks runs, with heavy.mjs and a stand-in vite. */
function fixture(root: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|AUTHOR_.*|COMMITTER_.*)$/.test(key)));
  const git = (...args: string[]) => {
    const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: root, env, encoding: 'utf8', timeout: 60_000 });
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
    return result.stdout.trim();
  };
  const write = (file: string, text: string, mode?: number) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text, mode ? { mode } : undefined);
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Contract Fixture');
  git('config', 'user.email', 'contract@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  write('.gitignore', 'node_modules/\nout/\n');
  // typecheck:now and test:now are the sandbox's (through heavy.mjs); typecheck and test, merge_issue's.
  write('package.json', `${JSON.stringify({ name: 'sandbox-fixture', private: true, scripts: { 'typecheck:now': 'node -e ""', 'test:now': 'node --test tests/fixture.test.mjs', typecheck: 'node -e ""', test: 'node --test tests/fixture.test.mjs' } }, null, 2)}\n`);
  // merge_issue links the repository's node_modules into its pinned worktree when the lock files match.
  write('package-lock.json', `${JSON.stringify({ name: 'sandbox-fixture', lockfileVersion: 3, requires: true, packages: {} }, null, 2)}\n`);
  write('scripts/heavy.mjs', fs.readFileSync(fileURLToPath(new URL('../../scripts/heavy.mjs', import.meta.url)), 'utf8'));
  write('scripts/bundle-guard.mjs', 'process.exit(0);\n');
  write('tests/fixture.test.mjs', "import test from 'node:test';\ntest('the fixture works', () => {});\n");
  // npx finds vite in the project's own node_modules (the sandbox links it): it only makes the out folder.
  write('node_modules/.bin/vite', '#!/bin/sh\nwhile [ "$#" -gt 0 ]; do if [ "$1" = "--outDir" ]; then mkdir -p "$2"; fi; shift; done\n', 0o755);
  git('add', '-A');
  git('commit', '-qm', 'fixture');
  return git;
}

async function actor(t: Target, projectId: string, name: string, role: string): Promise<Actor> {
  const agent = await t.api.createAgent({ name, projectId, engine: 'antigravity', role, autonomy: 'full', worktree: false });
  const prompt = `Contract turn for ${agent.id}`;
  await t.api.send(agent.id, prompt);
  const turn = await t.engines.nextTurn({ text: prompt });
  assert.ok(turn.token, 'the stub received the agent MCP token');
  return { ...agent, token: turn.token, turn };
}

async function comms(t: Target, who: Actor, tool: string, args: Record<string, unknown> = {}, status = 200) {
  const response = await t.http('POST', '/api/comms', { tool, args }, { 'x-podcode-user': '', Authorization: `Bearer ${who.token}` });
  assert.equal(response.status, status, `${tool}: ${response.text.slice(0, 1000)}`);
  return typeof response.json?.podcodeMidTurnMail === 'string' ? response.json.result : response.json;
}

/** describe.ts clip: one line, at most `max` UTF-16 units, "..." when cut. */
function clip(text: string, max: number) {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}...` : flat;
}

async function until<T>(what: string, probe: () => Promise<T | undefined>, ms: number): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

test('review_sandbox runs the submitted commit for the reviewer holding the review; the line goes on the issue and the result comes as its turn', { timeout: 300_000 }, async () => {
  const t = await start();
  try {
    // A fresh home has quiet hours from 22:00, which hold PodCode's own turns (the result's) on either core.
    await t.api.settings({ ...QUIET_HOURS_OFF });
    const p = await t.api.addProject({ path: t.dir('project'), name: 'Sandbox' });
    const git = fixture(p.path);
    const ada = await actor(t, p.id, 'Ada', 'dev');
    const rex = await actor(t, p.id, 'Rex', 'reviewer');
    const view = await t.api.addIssue({ projectId: p.id, text: 'Implement the fixture' });
    const issue = view.issues.find((i: { text: string }) => i.text === 'Implement the fixture');
    await comms(t, ada, 'claim_issue', { issue_id: issue.key });
    const branch = `feat/${issue.key}-fixture`;
    git('checkout', '-q', '-b', branch);
    fs.writeFileSync(path.join(p.path, 'feature.txt'), 'feature\n');
    git('add', 'feature.txt');
    git('commit', '-qm', `${issue.key}: the feature`);
    const sha = git('rev-parse', 'HEAD');
    git('checkout', '-q', 'main');
    await comms(t, ada, 'submit_issue', { issue_id: issue.key, branch, sha });
    await comms(t, rex, 'claim_issue', { issue_id: issue.key });

    // The developer does not hold the review: refused, nothing runs.
    const refused = await comms(t, ada, 'review_sandbox', { issue_id: issue.key }, 403);
    assert.match(refused.error, /reviewers and testers/);
    const started = await comms(t, rex, 'review_sandbox', { issue_id: issue.key });
    assert.deepEqual({ ...started, note: undefined }, { started: true, issue: issue.key, branch, sha, note: undefined });
    await comms(t, rex, 'review_sandbox', { issue_id: issue.key }, 409);
    // The reviewer ends its turn; the run goes on in the background.
    await rex.turn.complete('Started the sandbox.');

    const line = await until('the sandbox line on the issue', async () => {
      const now = (await t.api.superView()).issues.find((i: { id: string }) => i.id === issue.id);
      const last = now?.activity.at(-1);
      return typeof last?.text === 'string' && last.text.startsWith(`review_sandbox for ${issue.key}`) ? last.text as string : undefined;
    }, 240_000);
    const at = `review_sandbox for ${issue.key}, ${branch} at ${sha.slice(0, 10)}`;
    assert.match(line, new RegExp(`^${at.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}: merged onto main [0-9a-f]{7} \\(tree [0-9a-f]{7}\\); typecheck exit 0, suite exit 0 \\(1/1 passed\\), bundle-guard exit 0\\. All checks passed\\. Logs: \\S+$`));

    // Once free, the reviewer gets the result as a turn of its own, after the line as a system entry.
    const result = await t.engines.nextTurn({ text: /the review_sandbox you started for/ }, 60_000);
    assert.ok(result.prompt.includes(`PodCode (ACH-213): the review_sandbox you started for ${issue.key} finished.\n${line}\n\nIn full (logs are files you can read):\n{`), result.prompt.slice(0, 400));
    assert.match(result.prompt, /"merged": true/);
    assert.ok(result.prompt.includes('\n\nUse it in your review: review_issue with passed or failed, naming the branch and the full SHA.'));
    const entries = await t.api.entries(rex.id);
    assert.ok(entries.some((e: { kind: string; text?: string }) => e.kind === 'system' && e.text === clip(line, 300)), 'the line as a system entry');
    await result.complete('Read it.');
    const logs = /Logs: (\S+)$/.exec(line)![1];
    fs.rmSync(logs, { recursive: true, force: true });
  } finally {
    await t.stop();
  }
});

test('take_action merge named by its issue merges the commit a reviewer the user made passed; the result goes on the issue and main moves', { timeout: 300_000 }, async () => {
  const t = await start();
  try {
    await t.api.settings({ superAutonomy: 'full', superPaused: true }); // no claim prompts competing with these turns
    const p = await t.api.addProject({ path: t.dir('project'), name: 'Merge' });
    const git = fixture(p.path);
    const ada = await actor(t, p.id, 'Ada', 'dev');
    const rex = await actor(t, p.id, 'Rex', 'reviewer');
    const sup = await t.api.createSuper();
    const prompt = `Contract turn for ${sup.id}`;
    await t.api.send(sup.id, prompt);
    const chief: Actor = { ...sup, token: (await t.engines.nextTurn({ text: prompt })).token } as Actor;
    const view = await t.api.addIssue({ projectId: p.id, text: 'Merge the fixture' });
    const issue = view.issues.find((i: { text: string }) => i.text === 'Merge the fixture');
    await comms(t, ada, 'claim_issue', { issue_id: issue.key });
    const branch = `feat/${issue.key}-merge`;
    git('checkout', '-q', '-b', branch);
    fs.writeFileSync(path.join(p.path, 'feature.txt'), 'feature\n');
    git('add', 'feature.txt');
    git('commit', '-qm', `${issue.key}: the feature`);
    const sha = git('rev-parse', 'HEAD');
    git('checkout', '-q', 'main');
    const before = git('rev-parse', 'main');
    await comms(t, ada, 'submit_issue', { issue_id: issue.key, branch, sha });

    const step = { kind: 'merge', summary: `Merge ${branch}`, why: 'Passed review.', agent: ada.id, project: p.id, branch, commit: sha, issue: issue.key, undo: `git reset --hard ${before} on main (not pushed)` };
    // Before a pass: the gate refuses, and nothing runs.
    assert.match((await comms(t, chief, 'take_action', step, 409)).error, /No reviewer you made has passed/);
    await comms(t, rex, 'claim_issue', { issue_id: issue.key });
    await comms(t, rex, 'review_issue', { issue_id: issue.key, verdict: 'passed', findings: `${branch} at ${sha}: typecheck 0, tests pass.` });

    const done = await comms(t, chief, 'take_action', step);
    assert.equal(done.verdict, 'act');
    assert.deepEqual(done.receipt.merging, { issue: issue.key, branch, sha });
    const line = await until('the merge line on the issue', async () => {
      const now = (await t.api.superView()).issues.find((i: { id: string }) => i.id === issue.id);
      const text = now?.activity.map((e: { text?: string }) => e.text ?? '').find((x: string) => /^(Merged|merge_issue did not merge) /.test(x));
      return typeof text === 'string' ? text : undefined;
    }, 240_000);
    const merged = new RegExp(`^Merged ${branch.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')} at ${sha} into local main as ([0-9a-f]{40}) \\(merge_issue, ACH-213\\): typecheck 0, test 0 in the pinned worktree\\. Not pushed\\.$`).exec(line);
    assert.ok(merged, line);
    // Main is the verified merge: the old main and the passed commit, nothing else.
    assert.equal(git('rev-parse', 'main'), merged[1]);
    assert.equal(git('rev-list', '--parents', '-n', '1', 'main'), `${merged[1]} ${before} ${sha}`);
    assert.equal(git('log', '-1', '--format=%s', 'main'), `Merge ${branch} (${issue.key}): reviewed ${sha}`);
  } finally {
    await t.stop();
  }
});
