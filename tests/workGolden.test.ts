import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { layoutGraph, type GraphInput } from '../shared/graph.ts';
import { namesInMergeSubject, parseDecorations } from '../shared/work.ts';
import { isReadOnlyGit, parseWorktrees } from '../server/work.ts';

// ACH-264 (R5a): the golden table the Rust Work slice (rust/podcode-core/src/work) is tested against:
// what the TypeScript readers return for each case, each written as JSON.stringify writes it, so key
// order and number forms count too. If one of them changes on purpose, regenerate it
// (PODCODE_WRITE_GOLDEN=1) and the Rust test shows what to port.

const GOLDEN = path.join(import.meta.dirname, 'fixtures', 'work', 'work-golden.json');

const H1 = 'a'.repeat(40);
const H2 = '0123456789abcdef0123456789abcdef01234567';

const WORKTREES = [
  `worktree /repo\0HEAD ${H1}\0branch refs/heads/main\0\0worktree /repo/wt\0HEAD ${H2}\0detached\0\0worktree /gone\0HEAD 123\0branch refs/heads/feat/x\0locked\0prunable gitdir file points to non-existent location\0\0`,
  'worktree /a\nHEAD 1\nbranch refs/heads/main\n\nworktree /b\nHEAD 2\nbare\n\n\n',
  '',
  'worktree /x\0HEAD\0branch\0\0',
  'worktree /p with space\0HEAD abc\0branch refs/heads/refs/heads/odd\0\0',
  'garbage\0\0worktree /y\0locked reason\0\0',
  'worktree /z\0HEADX 1\0branchy 2\0\0',
  'worktree /n\nHEAD 1\n\n\n\nworktree /m\nbranch refs/heads/dev',
];

const DECORATIONS = [
  'HEAD -> refs/heads/main, refs/remotes/origin/main, refs/remotes/origin/HEAD, tag: refs/tags/v1.0',
  'refs/heads/feat/x, refs/remotes/upstream/feat/x, refs/remotes/origin/feat/x',
  'HEAD',
  '',
  'refs/remotes/origin/only',
  'tag: v2',
  ' refs/heads/a , refs/heads/b , ﻿refs/heads/c, \u0085refs/heads/d',
  'refs/heads/x, refs/heads/x, refs/remotes/origin/x, refs/remotes/upstream/x',
  'refs/remotes/noslash',
  'refs/stash, HEAD -> refs/heads/dev, refs/tags/plain',
  ',,, ,refs/heads/y',
];

const SUBJECTS = [
  'Merge feat/x (Fen, Ada): done',
  'Merge feat/x (Fen and Ada)',
  'Merge feat/x (Fen,Ada ,  Bo and  Cy)',
  'Merge  feat/x  (Pia)',
  'Merge feat/x(Pia)',
  'Merge (Pia)',
  'Merged feat/x (Pia)',
  'Merge feat/x ()',
  `Merge feat/x (${'a'.repeat(80)})`,
  `Merge feat/x (${'a'.repeat(81)})`,
  'Merge feat/x (Ünïcode, Bob)',
  'Merge feat/x (Sand andrew, Bo)',
  'Merge feat/x (A and B and C)',
  'Merge feat/x (Pia):\nsecond',
  'Merge feat/x (Pia)',
  `Merge feat/x (${'😀'.repeat(40)})`,
  `Merge feat/x (${'😀'.repeat(41)})`,
  'Merge feat/x (Pia, )',
  'Merge feat/x (and)',
  'Merge feat/x ( and Bo)',
  'Merge feat/x (Bo ,, Cy)',
  'Merge feat/x (a.b-c_d e)',
  'Merge feat/x (x y, Zed)',
  'Merge feat/x (Bo\u0085, Cy)',
  'Merge feat/x (Abcdefghijklmnopqrstuvwxy, Abcdefghijklmnopqrstuvwx)',
  'Merge pull request #12 from user/branch',
  'merge feat/x (Pia)',
  'Merge feat/x (Pia) (Bo)',
  'Merge feat/x (Pia, Bo)) tail',
  'Merge feat/x\t(Tab)',
];

const GIT_ARGS: string[][] = [
  ['reflog', 'show', '--format=%gs', 'refs/heads/x'], ['reflog'], ['reflog', 'expire'],
  ['worktree', 'list', '--porcelain', '-z'], ['worktree', 'remove', 'x'], ['worktree', 'list'],
  ['rev-list', '--first-parent', 'a..b'], ['log', '--output=/tmp/x'], ['log', '-o'], ['log', '--outputs'],
  ['log', '--exec-path'], ['log', '--write'], ['log', '--ext-diff'], ['log', '--textconv'], ['log', '--no-textconv'],
  ['log', '--output'], ['log', '--exec'], ['log', '--writeable'], ['log', '--write-tree'], ['log', '--execute'], ['log', '--ext-diffs'], ['log', '--write_x'],
  ['status', '--porcelain'], ['status'], ['ls-files', '--stage', '-z'], ['ls-files', '--stage'],
  ['merge-base', '--is-ancestor', 'a', 'b'], ['merge-base', '--octopus', H1, H2], ['merge-base', '--octopus', 'HEAD', 'x'],
  ['merge-base', '--octopus', H1.toUpperCase(), H2], ['merge-base', '--octopus', H1], ['merge-base', 'a', 'b'], ['merge-base', '-a', 'b'], ['merge-base', 'a', 'b', 'c'],
  ['diff', '--no-ext-diff', '--no-textconv', '--quiet'], ['diff', '--quiet'], ['diff', '--no-ext-diff', '--no-textconv', '--stat'],
  ['show', '--no-ext-diff', '--no-textconv', '--format=', '--patch', 'x'], ['show', '--no-ext-diff', '--no-textconv', '--patch', 'x'],
  ['for-each-ref', '--format=x', 'refs/heads'], ['symbolic-ref', '--quiet', '--short', 'HEAD'], ['symbolic-ref', '--short', 'HEAD', 'refs/heads/x'], ['symbolic-ref', 'HEAD'],
  ['config', '--get', 'x'], ['push'], ['commit'], [], ['rev-parse', '--git-path', 'FETCH_HEAD'], ['rev-parse', '--show-toplevel', '-o'],
];

const g = (hash: string, parents: string[], key: string | null = null, mergeKey: string | null = null): GraphInput => ({ hash, parents, key, mergeKey });
const GRAPHS: { main: boolean; commits: GraphInput[] }[] = [
  { main: true, commits: [g('a', ['b'], 'main'), g('b', ['c'], 'main'), g('c', [], 'main')] },
  { main: true, commits: [g('a', ['b'], 'main'), g('b', ['z'], 'main')] },
  { main: true, commits: [g('a', ['b', 'x'], 'main', 'Pia'), g('x', ['b']), g('b', ['y'], 'main')] },
  { main: true, commits: [g('t1', ['t0'], 'Ada'), g('a', ['b'], 'main'), g('t0', ['b'], 'Ada'), g('b', [], 'main')] },
  { main: true, commits: [g('m', ['a', 'x', 'y'], 'main', 'Bo'), g('x', ['a']), g('y', ['a']), g('a', [], 'main')] },
  { main: false, commits: [g('m', ['a', 'x']), g('x', ['a']), g('a', [])] },
  { main: true, commits: [g('a', ['n'], 'main'), g('n', ['b'], ''), g('b', ['q', 'r'], 'main', ''), g('q', []), g('r', ['s'])] },
  { main: true, commits: [g('s', ['a'], 'Cy'), g('a', ['b', 's2'], 'main', 'Cy'), g('s2', ['b'], null, 'Dee'), g('b', ['off'], 'main')] },
  { main: true, commits: [] },
  { main: true, commits: [g('x', ['y']), g('a', ['b'], 'main'), g('y', ['b'])] },
];

const OBJECT_KEYS = [
  ['Pia', '10', '2', 'main', '0', '01', '4294967295', '4294967294', '-1', '1.5', ''],
  ['b', 'a', 'c'],
  ['00', '0', ' 1', '1 ', '+1', '1e3', '9007199254740993'],
];

const NUMBERS = [1796507230664.0852, 1796507230664, 1700000000000.5, 1700000000000.123, 1.5, 0.1 + 0.2, 123.456, 1733420000123.4568, 0, -0, 1e-7, 9007199254740994];

function table() {
  return {
    parseWorktrees: WORKTREES.map(text => ({ in: text, out: JSON.stringify(parseWorktrees(text)) })),
    parseDecorations: DECORATIONS.map(text => ({ in: text, out: JSON.stringify(parseDecorations(text)) })),
    namesInMergeSubject: SUBJECTS.map(subject => ({ in: subject, out: JSON.stringify(namesInMergeSubject(subject)) })),
    isReadOnlyGit: GIT_ARGS.map(args => ({ in: args, out: isReadOnlyGit(args) })),
    layoutGraph: GRAPHS.map(c => ({ ...c, out: JSON.stringify(layoutGraph(c.commits, c.main ? { mainKey: 'main' } : {})) })),
    objectKeys: OBJECT_KEYS.map(keys => {
      const o: Record<string, number> = {};
      keys.forEach((k, i) => { o[k] = i; });
      return { in: keys, out: JSON.stringify(o) };
    }),
    numbers: NUMBERS.map(n => ({ in: String(n), out: JSON.stringify(n) })),
  };
}

test('the Work golden table matches what the TypeScript readers return', () => {
  const now = `${JSON.stringify(table(), null, 2)}\n`;
  if (process.env.PODCODE_WRITE_GOLDEN === '1') { fs.mkdirSync(path.dirname(GOLDEN), { recursive: true }); fs.writeFileSync(GOLDEN, now); }
  assert.equal(fs.readFileSync(GOLDEN, 'utf8'), now, 'a Work reader changed: regenerate the golden (PODCODE_WRITE_GOLDEN=1) and port the change to rust/podcode-core/src/work');
});
