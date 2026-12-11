#!/usr/bin/env node
// The TypeScript oracle for the Rust core's userWork (ACH-472). It runs server/userWork.ts isUserWork, the
// function the manager's userWork calls, over messages and conversations that cover find's first match,
// a missing or empty message id, userStarted's truthiness and ids that are absent on both sides.
// cases.json holds each case's inputs and answer; src/core/user_work_tests.rs replays them.
//
//   node rust/podcode-core/testdata/user-work/oracle.mjs           rewrites cases.json
//   node rust/podcode-core/testdata/user-work/oracle.mjs --check   fails if it is stale (npm test)
import fs from 'node:fs';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname);
const out = path.join(here, 'cases.json');
const { isUserWork } = await import('../../../../server/userWork.ts');

const messages = [
  { id: 'm-user', conversationId: 'c-user' },
  { id: 'm-auto', conversationId: 'c-auto' },
  { id: 'm-unset', conversationId: 'c-unset' },
  { id: 'm-yes', conversationId: 'c-yes' },
  { id: 'm-one', conversationId: 'c-one' },
  { id: 'm-zero', conversationId: 'c-zero' },
  { id: 'm-empty', conversationId: 'c-empty' },
  { id: 'm-gone', conversationId: 'c-gone' },
  { id: 'm-none' },
  { id: 'm-null', conversationId: null },
  { id: 'm-dup', conversationId: 'c-auto' },
  { id: 'm-dup', conversationId: 'c-user' },
  { id: 'm-twice', conversationId: 'c-twice' },
];
const conversations = [
  { id: 'c-user', userStarted: true },
  { id: 'c-auto', userStarted: false },
  { id: 'c-unset' },
  { id: 'c-yes', userStarted: 'yes' },
  { id: 'c-one', userStarted: 1 },
  { id: 'c-zero', userStarted: 0 },
  { id: 'c-empty', userStarted: '' },
  { userStarted: true },
  { id: 'c-twice', userStarted: false },
  { id: 'c-twice', userStarted: true },
];
const ids = [undefined, '', 'm-user', 'm-auto', 'm-unset', 'm-yes', 'm-one', 'm-zero', 'm-empty', 'm-gone', 'm-none', 'm-null', 'm-dup', 'm-twice', 'm-missing'];
const cases = ids.map(messageId => ({ messageId: messageId ?? null, out: isUserWork(messages, conversations, messageId) }));
// Without the conversation that has no id, a message without one is no user work.
const withoutBlank = conversations.filter(c => 'id' in c);
cases.push({ messageId: 'm-none', withoutBlank: true, out: isUserWork(messages, withoutBlank, 'm-none') });

const text = `${JSON.stringify({ about: 'ACH-472: written by oracle.mjs beside it; user_work_tests.rs replays it', messages, conversations, cases }, null, 1)}\n`;
if (process.argv.includes('--check')) {
  const held = fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : '';
  if (held !== text) { console.error('cases.json is stale: run node rust/podcode-core/testdata/user-work/oracle.mjs'); process.exit(1); }
  console.log(`${cases.length} cases match cases.json`);
} else {
  fs.writeFileSync(out, text);
  console.log(`wrote ${cases.length} cases (${cases.filter(c => c.out).length} user work)`);
}
