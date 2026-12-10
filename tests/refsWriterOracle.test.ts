import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ProjectRefs, type DecisionInput, type NoteInput } from '../server/projectRefs.ts';
import { HttpError } from '../server/errors.ts';
import { harness, projectDir } from './helpers.ts';

// ACH-309 (R11g): what the TypeScript notes writer (server/projectRefs.ts) writes, byte for byte,
// for the Rust single writer to replay (rust/podcode-core/src/refs/writer_tests.rs). Each case
// starts from its files, runs its operations, and records every result and every file after.
// The prompt cases record manager.ts refsText (and its sectionKey) for each kind of reader, and
// the lesson cases the title prepareLesson gives. If projectRefs.ts or refsText changes on
// purpose, regenerate it (PODCODE_WRITE_GOLDEN=1).

const GOLDEN = path.join(import.meta.dirname, '..', 'rust', 'podcode-core', 'fixtures', 'refs-writer', 'oracle.json');
const DATE = '2026-12-05';

type FileBody = { text: string } | { base64: string };
type Op =
  | { op: 'note' | 'decision'; code: string; input: Record<string, unknown> }
  | { op: 'prepare'; code: string; input: Record<string, unknown>; commit: boolean }
  | { op: 'seed' }
  | { op: 'record'; code: string; name: string; path: string };
interface Case { name: string; files?: Record<string, FileBody>; ops: Op[] }

/** Bytes as the golden holds them: text when they are UTF-8, else base64. */
function body(bytes: Buffer): FileBody {
  const text = bytes.toString('utf8');
  return Buffer.from(text, 'utf8').equals(bytes) ? { text } : { base64: bytes.toString('base64') };
}

function snapshot(root: string): Record<string, FileBody> {
  const out: Record<string, FileBody> = {};
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out[path.relative(root, full).split(path.sep).join('/')] = body(fs.readFileSync(full));
    }
  };
  walk(root);
  return out;
}

function plant(root: string, files: Record<string, FileBody> = {}): void {
  for (const [rel, file] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, 'text' in file ? Buffer.from(file.text, 'utf8') : Buffer.from(file.base64, 'base64'));
  }
}

/** A result as JSON: what was written, or the error the caller sees. */
function outcome(run: () => unknown): unknown {
  try {
    return { ok: JSON.parse(JSON.stringify(run())) };
  } catch (err) {
    return { error: { status: err instanceof HttpError ? err.status : 500, message: (err as Error).message } };
  }
}

function runCase(c: Case): { name: string; files: Record<string, FileBody>; ops: Op[]; results: unknown[]; after: Record<string, FileBody> } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'refs-oracle-'));
  const quiet = console.error;
  console.error = () => {};
  try {
    plant(root, c.files);
    const refs = new ProjectRefs(root);
    const results = c.ops.map(op => {
      if (op.op === 'note') return outcome(() => refs.addNote(op.code, op.input as unknown as NoteInput));
      if (op.op === 'decision') return outcome(() => refs.addDecision(op.code, op.input as unknown as DecisionInput));
      if (op.op === 'prepare') {
        let id = '';
        const prepared = outcome(() => {
          const p = refs.prepareNote(op.code, op.input as unknown as NoteInput);
          id = p.id;
          return op.commit ? p.commit() : null;
        });
        return { id, ...(prepared as object) };
      }
      if (op.op === 'seed') return outcome(() => refs.seed());
      const record = op as Extract<Op, { op: 'record' }>;
      return outcome(() => { refs.recordProject(record.code, { name: record.name, path: record.path }); return null; });
    });
    return { name: c.name, files: c.files ?? {}, ops: c.ops, results, after: snapshot(root) };
  } finally {
    console.error = quiet;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const note = (code: string, input: Record<string, unknown>): Op => ({ op: 'note', code, input: { author: 'Ada', addedBy: 'Ada', date: DATE, ...input } });
const decision = (code: string, input: Record<string, unknown>): Op => ({ op: 'decision', code, input: { decidedBy: 'You', addedBy: 'Ada', why: 'Because.', date: DATE, ...input } });
const text = (t: string): FileBody => ({ text: t });
const emoji = '\u{1F600}';

const CASES: Case[] = [
  {
    name: 'fresh project: headers, counters in JavaScript key order, replacing and outdating',
    ops: [
      note('ACH', { title: 'First  note\twith\nspaces', body: 'Line one   \n# not a heading\n\\ backslash\r\nline \t\n\n' }),
      decision('ACH', { title: 'Use Rust', decision: 'The core is Rust.', links: ['ACH-1', 'a, b', '  ', 'c'] }),
      note('ACH', { title: 'Second', body: 'More.', links: 'one link' }),
      decision('ACH', { title: 'Use Rust, really', decision: 'Still Rust.', replaces: 'ach-d1' }),
      note('ACH', { title: 'Correction', body: 'Fixes N1.', replaces: 'ACH-N1' }),
      decision('ACH', { title: 'Again', decision: 'x', replaces: 'ACH-D1' }),
      note('ACH', { title: 'Again', body: 'x', replaces: 'ACH-N1' }),
      decision('ACH', { title: 'Missing', decision: 'x', replaces: 'ACH-D99' }),
      decision('ACH', { title: 'Kind', decision: 'x', replaces: 'ACH-N2' }),
      decision('ACH', { title: 'Project', decision: 'x', replaces: 'ALL-D1' }),
      decision('ACH', { title: 'Shape', decision: 'x', replaces: 'D1' }),
      note('ACH', { title: 'Empty replaces', body: 'x', replaces: '' }),
      decision('ACH', { title: 'Null replaces', decision: 'x', replaces: null }),
      decision('ALL', { title: 'Cross project', decision: 'Everywhere.', why: '' }),
    ],
  },
  {
    name: 'a note, then a decision: the counter keeps N first',
    ops: [note('ACH', { title: 'Note', body: 'x' }), decision('ACH', { title: 'Decision', decision: 'x' })],
  },
  {
    name: 'checks, in the order TypeScript makes them',
    ops: [
      note('ACH', { title: '', body: 'x' }),
      note('ACH', { body: 'x' }),
      note('ACH', { title: 'x'.repeat(121), body: 'x' }),
      note('ACH', { title: 'x'.repeat(120), body: '' }),
      note('ACH', { title: 'Emoji title', body: `${emoji.repeat(2000)}` }),
      note('ACH', { title: 'Emoji title', body: `${emoji.repeat(2001)}` }),
      note('ACH', { title: 'Secret', body: 'the key is sk-ant-abcdefghijklmnopqrstuvwxyz0123' }),
      note('ACH', { title: 'Links', body: 'x', links: Array.from({ length: 11 }, (_, i) => `l${i}`) }),
      note('ACH', { title: 'Author', body: 'x', author: 'Ada (added  BY the server)' }),
      note('ACH', { title: 'Author', body: 'x', author: '' }),
      note('ACH', { title: 'Date', body: 'x', date: '2026-1-05' }),
      note('ACH', { title: 'Date', body: 'x', date: null }),
      note('ach', { title: 'Code', body: 'x' }),
      note('A', { title: 'Code', body: 'x', author: '' }),
      note('ACH', { title: 'Added by', body: 'x', addedBy: '' }),
      decision('ach', { title: 'Code', decision: 'x' }),
      decision('ACH', { title: 'Decision', decision: '' }),
      decision('ACH', { title: 'Why', decision: 'x', why: 'y'.repeat(1001) }),
      decision('ACH', { title: 'Who', decision: 'x', decidedBy: 'addedby me' }),
      decision('ACH', { title: 'Numbers', decision: 12, why: true, decidedBy: 7, links: [1, null, 'x'] }),
      decision('ACH', { title: 'Link limit', decision: 'x', links: ['y'.repeat(301)] }),
      note('ACH', { title: 'Multiline', body: 'a \t b   c\t\rd  \r\n  ' }),
    ],
  },
  {
    name: 'hand edits: counters, malformed and repeated headings, U+2028, leading zeros',
    files: {
      'ACH/.ids.json': text('{"N":5,"X":9,"D":2.0}\n'),
      'ACH/notes.md': text('# Notes (ACH)\n\n## ACH-N3  Three\n- author: Me\n\nBody.\n## ACH-N9\nmalformed, no title\n## ACH-N3  Repeat\nSkipped.\n## ACH-N1234567  Too long\nignored\ntext ## ACH-N12  After a separator\n'),
      'ACH/decisions.md': text('# Decisions (ACH)\n\n## ACH-D007  Old one\n\nNo fields at all.\n\n## ACH-D3  Hand\n- decided by: Me\n- why: x\n- links:\n\nBody.\n'),
      'OPS/.ids.json': text('{"D":1e3,"N":-1}'),
      'OPS/notes.md': text('﻿'),
      'OPS/decisions.md': text('  \n\t\n'),
      'NEW/.ids.json': text('{"N":2.5}'),
    },
    ops: [
      note('ACH', { title: 'Past the separator', body: 'x' }),
      decision('ACH', { title: 'Replaces zeros', decision: 'x', replaces: 'ACH-D7' }),
      decision('ACH', { title: 'Replaces hand', decision: 'x', replaces: 'ACH-D3' }),
      note('ACH', { title: 'Repeat', body: 'x', replaces: 'ACH-N3' }),
      decision('OPS', { title: 'After 1e3', decision: 'x' }),
      note('OPS', { title: 'BOM file', body: 'x' }),
      note('NEW', { title: 'Fraction ignored', body: 'x' }),
    ],
  },
  {
    name: 'CRLF and invalid UTF-8 kept as they are, but for the line rewritten',
    files: {
      'CRL/decisions.md': text('# Decisions (CRL)\r\n\r\n## CRL-D1  Windows\r\n- decided by: Me\r\n- status: active\r\n- links:\r\n\r\nBody.\r\n'),
      // 0xFF and a cut-short sequence: Node reads each as U+FFFD.
      'BAD/notes.md': { base64: Buffer.from('# Notes (BAD)\n\n## BAD-N1  Bytes \xff\n- author: Me\n\nx\xc3(\n\n\n', 'latin1').toString('base64') },
    },
    ops: [
      decision('CRL', { title: 'Newer', decision: 'x', replaces: 'CRL-D1' }),
      note('BAD', { title: 'Next', body: 'x', replaces: 'BAD-N1' }),
    ],
  },
  {
    name: 'lessons: prepared and committed, prepared and dropped',
    ops: [
      { op: 'prepare', code: 'ACH', input: { title: 'Lesson: one', body: 'Learned.', author: 'Ada', addedBy: 'Ada', date: DATE }, commit: true },
      { op: 'prepare', code: 'ACH', input: { title: 'Lesson: dropped', body: 'Never sent.', author: 'Ada', addedBy: 'Ada', date: DATE }, commit: false },
      { op: 'prepare', code: 'ACH', input: { title: 'Lesson: two', body: 'Again.', author: 'Ada', addedBy: 'Ada', date: DATE }, commit: true },
      { op: 'prepare', code: 'ACH', input: { title: '', body: 'x', author: 'Ada', addedBy: 'Ada', date: DATE }, commit: true },
    ],
  },
  {
    name: 'seed.json: once per key, titles already there, replaces by key, bad entries; codes and project.json',
    files: {
      'seed.json': text(JSON.stringify({ entries: [
        { key: 'b', project: 'ach', type: 'decision', title: 'Seeded decision', why: 'x', date: DATE },
        { key: '10', project: 'ACH', type: 'note', title: 'Seeded note', body: 'Body.', author: 'Lee', links: ['x'], date: DATE },
        { key: '2', project: 'ACH', type: 'decision', title: 'Replacement', decision: 'New.', replaces: 'b', decided_by: null, date: DATE },
        { key: 'a', project: 'ACH', type: 'note', title: 'Already  here', date: DATE },
        { key: 'bad', project: 'a-b', title: 'x', date: DATE },
        { key: 'nodate', project: 'ACH', title: 'Null date', date: null },
        { key: 'keep', project: 'ACH', title: 'Recorded before', date: DATE },
        { project: 'ACH', title: 'No key', date: DATE },
        null,
        'string',
        { key: 3, project: 'ALL', title: 'Numeric key', date: DATE },
      ] })),
      '.seeded.json': text('{\n  "keep": "ACH-D40",\n  "7": "ACH-N1"\n}\n'),
      'ACH/notes.md': text('# Notes (ACH)\n\n## ACH-N1  Already here\n- author: Me\n\nx\n'),
    },
    ops: [
      { op: 'seed' },
      { op: 'seed' },
      { op: 'record', code: 'ACH', name: 'agent "comms" harness', path: '/Users/x/Workspace/agent-comms-harness' },
      { op: 'record', code: 'Ach', name: 'x', path: '/x' },
    ],
  },
  {
    name: 'seed.json as a plain array; a broken seed.json is no seed',
    files: { 'seed.json': text(JSON.stringify([{ key: 'k', project: 'ALL', title: 'Array form', date: DATE }])) },
    ops: [{ op: 'seed' }],
  },
  { name: 'broken seed.json', files: { 'seed.json': text('{nope') }, ops: [{ op: 'seed' }] },
];

/** What refsText gives each kind of reader, and the lesson titles prepareLesson makes. */
async function prompts(): Promise<{ files: Record<string, FileBody>; projects: { code: string; name: string }[]; readers: unknown[]; lessons: unknown[] }> {
  const h = harness();
  try {
    const m = h.manager as unknown as Record<string, any>;
    const store = m.store as { projects: Map<string, { id: string; code?: string; name: string }> };
    const made = ['alpha', 'beta-web', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta', 'iota', 'kappa'].map(name => h.manager.addProject({ path: projectDir(h.dir, name) }));
    const refs = m.refs as ProjectRefs;
    const big = (code: string, n: number, word: string) => {
      for (let i = 1; i <= n; i++) {
        refs.addDecision(code, { title: `${word} decision ${i} ${'w'.repeat(i % 7 * 9)}`, decision: 'x', why: '', decidedBy: i % 3 ? 'You' : 'Lee', addedBy: 'Ada', date: DATE });
        if (i % 2) refs.addNote(code, { title: `${word} note ${i}`, body: 'x', author: 'Ada', addedBy: i % 4 ? 'Ada' : 'Bo', date: DATE });
      }
    };
    const codes = made.map(p => store.projects.get(p.id)!.code!);
    refs.addNote(codes[0], { title: `${'a'.repeat(98)}${emoji}tail`, body: 'x', author: 'Ada', addedBy: 'Ada', date: DATE });
    refs.addDecision(codes[0], { title: 'Old way', decision: 'x', why: '', decidedBy: 'You', addedBy: 'Ada', date: DATE });
    refs.addDecision(codes[0], { title: 'New way', decision: 'x', why: '', decidedBy: 'You', addedBy: 'Ada', replaces: `${codes[0]}-D1`, date: DATE });
    refs.addNote(codes[0], { title: 'Wrong', body: 'x', author: 'Ada', addedBy: 'Ada', date: DATE });
    refs.addNote(codes[0], { title: 'Right', body: 'x', author: 'Ada', addedBy: 'Ada', replaces: `${codes[0]}-N2`, date: DATE });
    for (const [i, code] of codes.slice(1).entries()) big(code, 40 + i * 3, `P${i}`);
    refs.addDecision('ALL', { title: 'Everyone', decision: 'x', why: '', decidedBy: 'You', addedBy: 'Ada', date: DATE });
    // A folder with no project in the Store: named by its project.json, or by its code alone.
    refs.recordProject('ORF', { name: 'orphan', path: '/gone' });
    refs.addNote('ORF', { title: 'Orphan note', body: 'x', author: 'Ada', addedBy: 'Ada', date: DATE });
    refs.addNote('BAR', { title: 'Bare note', body: 'x', author: 'Ada', addedBy: 'Ada', date: DATE });
    // Project names with no index: a project whose files are empty is left out.
    const readers = [
      { reader: { kind: 'super' }, agent: { role: 'super', projectIds: null } },
      { reader: { kind: 'projects', codes: [codes[1], codes[0]] }, agent: { role: 'worker', projectIds: [made[1].id, made[0].id] } },
      { reader: { kind: 'projects', codes: [] }, agent: { role: 'worker', projectIds: [] } },
      { reader: { kind: 'everywhere' }, agent: { role: 'worker', projectIds: null } },
    ].map(({ reader, agent }) => {
      const text = Buffer.from(m.refsText({ id: 'x', name: 'X', ...agent }) as string, 'utf8').toString('utf8');
      return { reader, text, key: createHash('sha256').update(m.refsText({ id: 'x', name: 'X', ...agent }) as string).digest('hex').slice(0, 16) };
    });
    const projects = [...store.projects.values()].filter(p => p.code).map(p => ({ code: p.code!, name: p.name }));
    // The files the readers saw, before the lessons below add to ALL. project.json names each
    // project's temporary folder; only its name is read here.
    const files = Object.fromEntries(Object.entries(snapshot(refs.root)).map(([rel, file]) => [rel, 'text' in file ? { text: file.text.split(h.dir).join('/tmp/harness') } : file]));
    const lessons = [
      'Short one. Then more.',
      'No full stop at all',
      `${'b'.repeat(96)}${emoji}${'c'.repeat(10)}. Second.`,
      `${'word '.repeat(19)}wordy${'z'.repeat(9)} end. Next!`,
      '  Spaces\n\tinside?  Yes. ',
      'Wait!Not split. Here',
    ].map(text => {
      const prepared = m.prepareLesson({ id: 'lesson-agent', name: 'Ada', role: 'worker', projectIds: [] }, text, 'ALL', []) as { id: string; commit: () => string | undefined };
      assert.equal(prepared.commit(), undefined);
      return { text, title: refs.entries('ALL', 'N').find(e => e.id === prepared.id)!.title };
    });
    return { files, projects, readers, lessons };
  } finally {
    await h.manager.shutdown();
  }
}

test('the refs-writer golden matches what the TypeScript notes writer and refsText give', async () => {
  const now = `${JSON.stringify({ cases: CASES.map(runCase), prompts: await prompts() }, null, 2)}\n`;
  if (process.env.PODCODE_WRITE_GOLDEN === '1') {
    fs.mkdirSync(path.dirname(GOLDEN), { recursive: true });
    fs.writeFileSync(GOLDEN, now);
  }
  assert.equal(fs.readFileSync(GOLDEN, 'utf8'), now, 'projectRefs.ts or refsText changed: regenerate the golden (PODCODE_WRITE_GOLDEN=1)');
});
