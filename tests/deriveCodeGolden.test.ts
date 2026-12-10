import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { deriveCode, ProjectRefs } from '../server/projectRefs.ts';

// ACH-345: deriveCode (server/projectRefs.ts), the code a new project gets, for the Rust port
// (podcode_core::refs::writer::derive_code, replayed in rust/podcode-core/src/core/lifecycle_tests.rs).
// Each case: the project's name and path, the codes already taken, and the refs folder (codes.json,
// each code's project.json). Regenerate with PODCODE_WRITE_GOLDEN=1 if deriveCode changes on purpose.

const GOLDEN = path.join(import.meta.dirname, '..', 'rust', 'podcode-core', 'fixtures', 'core-lifecycle', 'derive-code.json');

interface Case { name: string; path: string; taken: string[]; files?: Record<string, string> }

const CASES: Case[] = [
  { name: 'web', path: '/p/web', taken: [] },
  { name: 'agent-comms-harness', path: '/p/ach', taken: [] },
  { name: 'agentCommsHarness', path: '/p/ach2', taken: [] },
  { name: 'brain dump', path: '/p/bd', taken: [] },
  { name: 'Orca Site', path: '/p/os', taken: ['OSI'] },
  { name: 'ab', path: '/p/ab', taken: [] },
  { name: 'x', path: '/p/x', taken: [] },
  { name: '123 numbers first', path: '/p/n', taken: [] },
  { name: '日本語', path: '/p/jp', taken: [] },
  { name: 'straße', path: '/p/st', taken: [] },
  { name: 'all', path: '/p/all', taken: [] },
  { name: 'webapp', path: '/p/webapp', taken: ['WEB', 'WEA', 'WEP', 'WEP2'] },
  { name: 'web', path: '/p/web3', taken: ['WEB', 'WEB2'] },
  { name: 'Web', path: '/p/web4', taken: [], files: { 'WEB/project.json': JSON.stringify({ name: 'other', path: '/p/elsewhere' }) } },
  { name: 'Web', path: '/p/web5', taken: [], files: { 'WEB/project.json': JSON.stringify({ name: 'web', path: '/p/web5' }) } },
  { name: 'Mine', path: '/p/mine', taken: [], files: { 'ZZZ/project.json': JSON.stringify({ path: '/p/mine' }) } },
  { name: 'Acme Web', path: '/Users/me/acme-web', taken: [], files: { 'codes.json': JSON.stringify({ 'acme-web': 'acm', 'Other': 'OTH', bad: 'a-b', num: 7 }) } },
  { name: 'Other', path: '/Users/me/whatever', taken: [], files: { 'codes.json': JSON.stringify({ other: 'oth' }) } },
  { name: 'Acme Web', path: '/Users/me/acme-web', taken: ['ACM'], files: { 'codes.json': JSON.stringify({ 'acme-web': 'ACM' }) } },
  { name: 'Acme Web', path: '/Users/me/acme-web', taken: [], files: { 'codes.json': JSON.stringify({ 'acme-web': 'ALL' }) } },
  { name: 'Acme Web', path: '/Users/me/acme-web', taken: [], files: { 'codes.json': '{not json' } },
];

function run(c: Case): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'derive-code-'));
  try {
    for (const [rel, body] of Object.entries(c.files ?? {})) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), body);
    }
    try {
      return deriveCode({ name: c.name, path: c.path }, new Set(c.taken), new ProjectRefs(root));
    } catch (err) {
      return `error: ${(err as Error).message}`;
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('the derive-code golden matches what deriveCode gives', () => {
  const now = `${JSON.stringify(CASES.map(c => ({ ...c, files: c.files ?? {}, code: run(c) })), null, 2)}\n`;
  if (process.env.PODCODE_WRITE_GOLDEN === '1') {
    fs.mkdirSync(path.dirname(GOLDEN), { recursive: true });
    fs.writeFileSync(GOLDEN, now);
  }
  assert.equal(fs.readFileSync(GOLDEN, 'utf8'), now, 'deriveCode changed: regenerate the golden (PODCODE_WRITE_GOLDEN=1)');
});
