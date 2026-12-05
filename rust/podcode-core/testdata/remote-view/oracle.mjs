#!/usr/bin/env node
// The TypeScript oracle for remote_view.rs (ACH-330): it runs the real TS functions over edge
// cases and records exactly what they return. The Rust tests (src/remote_view.rs) replay every case
// and must produce the same bytes (JSON.stringify against serde_json::to_string, key order kept).
//
//   node --import ./tests/isolate.ts rust/podcode-core/testdata/remote-view/oracle.mjs [--check]
//
// It rewrites cases.json beside this file; with --check it only fails when cases.json is out of
// date (tests/remoteViewOracle.test.ts runs it in npm test, ACH-358).
import fs from 'node:fs';
import path from 'node:path';
import { namespaceIds, remoteAgent, remoteProject, remoteTerminal, remoteBrowserTab, remoteApproval, remoteConversation, remoteEntry, remoteMessage, stripPrefix, BODY_ID_FIELDS } from '../../../../server/machineView.ts';
import { remoteId, splitRemoteId } from '../../../../shared/machines.ts';
import { friendlyMachineName } from '../../../../shared/machineName.ts';
import { remoteMessageInput, frameRemoteMessage, conversationCapRefusal, NEW_CONVERSATIONS } from '../../../../server/remoteServer.ts';

const here = path.dirname(new URL(import.meta.url).pathname);
const M = 'mach_0123abcd';
const machine = { id: M, name: 'Akashs-Mac-mini.local' };
const EMOJI = '\u{1F600}';

/** A string Rust can hold: no lone surrogate (serde_json refuses one on parse). */
const wellFormed = s => s.isWellFormed();

// ---- namespacing --------------------------------------------------------------------------------
const nested = {
  id: 'self', agentId: 'a1', projectId: 'p1', fromAgentId: 'a2', toAgentId: 'a3', conversationId: 'c1', startedBy: 'a4', other: 'x',
  agentIds: ['a1', '', 7, null, { agentId: 'no-walk' }], projectIds: 'not-a-list',
  laneOwners: { lane1: 'a5', lane2: '', lane3: 9 },
  deep: { more: [{ agentId: 'a6', list: [{ projectId: 'p2' }] }], conversationId: { agentId: 'object-not-walked' } },
  empty: '', zero: 0, flag: false, nothing: null,
  agentId2: 'untouched',
};
const idVariety = { agentId: '', projectId: null, fromAgentId: 5, toAgentId: ['x'], conversationId: { a: 1 }, startedBy: 'ok', laneOwners: ['array-not-object'] };

const namespace = [
  { fn: 'namespaceIds', args: [nested, M] },
  { fn: 'namespaceIds', args: [idVariety, M] },
  { fn: 'namespaceIds', args: [[{ agentId: 'a' }, 'str', 3, null], M] },
  { fn: 'namespaceIds', args: ['top-level-string', M] },
  { fn: 'remoteAgent', args: [{ id: 'a1', name: 'Ada', projectIds: ['p1', 'p2'], role: 'dev', status: 'idle' }, machine] },
  { fn: 'remoteAgent', args: [{ name: 'Ada', id: 'a1', machine: { id: 'old', name: 'old' }, projectId: 'p1' }, machine] },
  { fn: 'remoteProject', args: [{ id: 'p1', name: 'web', path: '/x', leadAgentId: 'a1', agentId: 'a2' }, machine] },
  { fn: 'remoteTerminal', args: [{ id: 't1', title: 'zsh', cwd: '/x', agentId: 'a1' }, machine] },
  { fn: 'remoteBrowserTab', args: [{ id: 'tab1', url: 'https://x', title: 'X', loading: false, canGoBack: true, canGoForward: false, errors: 0, agentId: 'a1', driving: false, paused: true, takenBy: 'Laptop' }, M] },
  { fn: 'remoteBrowserTab', args: [{ id: 'tab2', url: 'u', title: '', loading: true, canGoBack: false, canGoForward: false, errors: 2, agentId: '', driving: false, paused: false }, M] },
  { fn: 'remoteBrowserTab', args: [{ agentId: null, id: 'tab3', url: 'u', title: 't', loading: false, canGoBack: false, canGoForward: false, errors: 0, driving: true, paused: false }, M] },
  { fn: 'remoteApproval', args: [{ id: 'ap1', agentId: 'a1', tool: 'Bash', input: { command: 'ls', agentId: 'inner' } }, M] },
  { fn: 'remoteConversation', args: [{ id: 'c1', agentIds: ['a1', 'a2'], startedBy: 'a1', createdAt: 1 }, M] },
  { fn: 'remoteEntry', args: [{ id: 'e1', agentId: 'a1', kind: 'agent', text: `hi ${EMOJI}`, ts: 2, conversationId: 'c1' }, M] },
  { fn: 'remoteMessage', args: [{ id: 'm1', conversationId: 'c1', fromAgentId: 'a1', toAgentId: 'a2', text: 'mach_0123abcd--looks-like-an-id', ts: 3 }, M] },
  { fn: 'stripPrefix', args: [{ id: `${M}--a1`, ids: [`${M}--a1`, 'mach_ffffffff--b', 'plain', 4], agentId: `${M}--a2`, nested: { projectId: `${M}--p1`, text: `${M}--free text`, deeper: [{ from: `${M}--x` }] }, toAgentId: 'mach_ffffffff--other', fromAgentId: null }, M] },
  { fn: 'stripPrefix', args: [[{ id: `${M}--z` }, `${M}--plain-string`], M] },
  { fn: 'remoteId', args: [M, 'a1'] },
  { fn: 'splitRemoteId', args: [`${M}--a1`] },
  { fn: 'splitRemoteId', args: [`${M}--multi\nline`] },
  { fn: 'splitRemoteId', args: ['mach_123--short'] },
  { fn: 'splitRemoteId', args: ['local-id'] },
  { fn: 'splitRemoteId', args: [`${M}--`] },
  { fn: 'splitRemoteId', args: [42] },
];
const nameCases = ['Akashs-Mac-mini.local', 'akashs--mac---mini.LOCAL', 'Mac.local (192.168.1.4)', 'Mac.local  (10.0.0.2)  ', '  Studio  ', 'my laptop', '.local', '-.local', 'a\r.local', 'a b.local', 'a -b.local', '﻿Mac.local﻿', 'a\u0085b.local', 'Mac.local (x (y))', 'Mac.localhost', 'Mac.local\n'];
const fns = { namespaceIds, remoteAgent, remoteProject, remoteTerminal, remoteBrowserTab, remoteApproval, remoteConversation, remoteEntry, remoteMessage, stripPrefix, remoteId, splitRemoteId, friendlyMachineName };
for (const name of nameCases) namespace.push({ fn: 'friendlyMachineName', args: [name] });
for (const c of namespace) {
  const out = fns[c.fn](...c.args);
  c.out = out === undefined ? null : JSON.stringify(out);
}

// ---- message validation (remoteMessageInput) ----------------------------------------------------
const base = { id: 'msg-1', fromAgentId: 'a1', fromName: 'Ada', toAgentId: 'b1', text: 'Please review', expectsReply: true };
const delegation = { kind: 'review', task: '  Review it  ', acceptanceCriteria: 'One pass', context: '  ctx  ', project: 'ACH', issue: { id: 'i1', key: 'ACH-1', title: 'T' } };
const report = { outcome: 'passed', summary: ' ok ', evidence: 'ran tests', lesson: { id: 'L1', text: 'lesson' } };
const validate = [
  base,
  { ...base, expectsReply: false, replyTo: 'm0' },
  { expectsReply: true, text: '  spaced  ', toAgentId: 'b1', fromName: '  Ada  ', fromAgentId: 'a1', id: 'msg_2' },
  { ...base, delegation },
  { ...base, delegation: { kind: 'implementation', task: 't', acceptanceCriteria: 'c' } },
  { ...base, delegation: { ...delegation, context: '   ' } },
  { ...base, report },
  { ...base, report: { outcome: 'done', summary: 's', evidence: 'e' } },
  { ...base, text: '﻿  bom trimmed  ﻿' },
  { ...base, text: '\u0085not trimmed by js\u0085' },
  { ...base, text: ' line sep ' },
  { ...base, text: ' nbsp　' },
  { ...base, text: 'x'.repeat(10_000) },
  { ...base, text: 'x'.repeat(10_001) },
  { ...base, text: EMOJI.repeat(5_000) },
  { ...base, text: EMOJI.repeat(5_000) + 'x' },
  { ...base, text: '   ' },
  { ...base, text: '' },
  { ...base, fromName: 'n'.repeat(80) },
  { ...base, fromName: 'n'.repeat(81) },
  { ...base, id: 'bad id' },
  { ...base, id: 'ünicode' },
  { ...base, id: 'x'.repeat(100) },
  { ...base, id: 'x'.repeat(101) },
  { ...base, id: '' },
  { ...base, fromAgentId: '' },
  { ...base, fromAgentId: 'a'.repeat(100) },
  { ...base, fromAgentId: 'a'.repeat(101) },
  { ...base, fromAgentId: ' padded ' },
  { ...base, expectsReply: 'yes' },
  { ...base, replyTo: null },
  { ...base, replyTo: '' },
  { ...base, extra: 1 },
  { ...base, delegation: { ...delegation, extra: 1 } },
  { ...base, delegation: { ...delegation, issue: { ...delegation.issue, extra: 1 } } },
  { ...base, delegation: { ...delegation, kind: 'other' } },
  { ...base, delegation: { ...delegation, context: 'c'.repeat(3001) } },
  { ...base, delegation: { ...delegation, project: 'p'.repeat(201) } },
  { ...base, delegation: { ...delegation, issue: { id: 'i', key: 'k' } } },
  { ...base, report: { ...report, lesson: { id: 'L', text: 't', more: 1 } } },
  { ...base, report: { ...report, outcome: 'maybe' } },
  { ...base, report: { ...report, evidence: '  ' } },
  { ...base, delegation: null },
  [base],
  'string',
  null,
  { ...base, text: 5 },
];
const validateCases = validate.map(input => {
  const r = remoteMessageInput.safeParse(input);
  return { input, ok: r.success, out: r.success ? JSON.stringify(r.data) : null };
});

// ---- framing (frameRemoteMessage) ---------------------------------------------------------------
const agents = [{ id: 'super-1', name: 'SuperAgent', role: 'super' }, { id: 'b1', name: 'Bea', role: 'dev' }, { id: 'c1', name: 'İrem', role: 'dev' }, { id: 'd1', name: 'ΟΔΥΣΣΕΥΣ', role: 'dev' }];
const frame = [
  { input: base, device: 'Akashs-Mac-mini.local' },
  { input: { ...base, toAgentId: 'super-1' }, device: 'Laptop' },
  { input: { ...base, fromName: 'bea' }, device: 'Akashs-Mac-mini.local' },
  { input: { ...base, fromName: 'BEA' }, device: 'My Laptop' },
  { input: { ...base, fromName: 'i̇rem' }, device: 'x.local' },
  { input: { ...base, fromName: 'οδυσσευς' }, device: 'x.local' },
  { input: { ...base, fromName: 'Bea', delegation }, device: 'Laptop' },
  { input: { ...base, delegation: { ...delegation, context: '' } }, device: 'Laptop' },
  { input: { ...base, report }, device: 'Laptop' },
  { input: { ...base, fromName: 'Bea' }, device: 'n'.repeat(200) },
  // The 120-unit cut lands inside an emoji: TS leaves a lone surrogate (see `wellFormed`).
  // "Bea (" is 5 units: 114 more puts the emoji's two halves at units 119 and 120, across the cut.
  { input: { ...base, fromName: 'Bea' }, device: 'n'.repeat(114) + EMOJI + 'tail' },
  { input: { ...base, fromName: 'Bea' }, device: 'n'.repeat(113) + EMOJI + 'tail' },
];
const frameCases = frame.map(c => {
  const parsed = remoteMessageInput.parse(c.input);
  const r = frameRemoteMessage(parsed, agents, c.device);
  const out = JSON.stringify(r);
  // Rust cannot hold a lone surrogate: where TS leaves one, Rust backs off one unit (as ACH-322 did
  // for wakeups.ts). The case records both, and says which the Rust side must match.
  const fixed = r.ok && !wellFormed(r.message.fromName)
    ? JSON.stringify({ ...r, message: { ...r.message, fromName: r.message.fromName.slice(0, -1) } })
    : null;
  return { input: c.input, agents, device: c.device, out: fixed ?? out, tsLeavesLoneSurrogate: fixed !== null };
});

// ---- the new-conversation cap -------------------------------------------------------------------
const cap = [
  { recent: [], now: 1_000_000, cap: NEW_CONVERSATIONS },
  { recent: Array.from({ length: 29 }, (_, i) => 1_000_000 + i), now: 1_100_000, cap: NEW_CONVERSATIONS },
  { recent: Array.from({ length: 30 }, (_, i) => 1_000_000 + i), now: 1_100_000, cap: NEW_CONVERSATIONS },
  { recent: [1_000_000, 1_000_500], now: 1_599_999, cap: { max: 2, windowMs: 600_000 } },
  { recent: [1_000_000, 1_000_500], now: 1_600_000, cap: { max: 2, windowMs: 600_000 } },
  { recent: [1_000_000], now: 1_000_000, cap: { max: 1, windowMs: 60_000 } },
  { recent: [1_000_000], now: 1_000_000, cap: { max: 1, windowMs: 90_000 } },
  { recent: [1_000_000], now: 1_000_000, cap: { max: 1, windowMs: 30_000 } },
  { recent: [1_000_000], now: 1_000_000, cap: { max: 1, windowMs: 150_000 } },
];
const capCases = cap.map(c => ({ ...c, out: JSON.stringify(conversationCapRefusal(c.recent, c.now, c.cap)) }));

// ---- LAN messages (server/lanProtocol.ts types; checked by round trip) ---------------------------
const lan = {
  requests: [
    { type: 'podcode:lan', op: 'relay', id: 'r1', machineId: 'mach_0123abcd', host: '192.168.1.4', port: 4330 },
    { type: 'podcode:lan', op: 'relay', id: 'r2', machineId: null, host: '100.64.0.7', port: 4330 },
    { type: 'podcode:lan', op: 'done', host: '100.64.0.7', port: 4330 },
    { type: 'podcode:lan', op: 'machines', machines: [{ id: 'mach_0123abcd', host: 'h', port: 1, active: true }, { id: 'mach_ffffffff', host: 'h2', port: 2, active: false }] },
    { type: 'podcode:lan', op: 'machines', machines: [] },
    { type: 'podcode:lan', op: 'probe', id: 'p1', fresh: true },
  ],
  replies: [
    { type: 'podcode:lan', id: 'r1', ok: true, port: 50123, secret: 'c2VjcmV0' },
    { type: 'podcode:lan', id: 'p1', ok: true, status: { state: 'granted', reason: 'connected', message: 'ok', checkedAt: 1796500000000 } },
    { type: 'podcode:lan', id: 'r3', ok: true },
    { type: 'podcode:lan', id: 'r2', ok: false, error: 'No route', code: 'EHOSTUNREACH' },
    { type: 'podcode:lan', id: 'r4', ok: false, error: 'Refused' },
  ],
  invalid: [
    { type: 'podcode:secret', op: 'probe', id: 'p', fresh: true },
    { type: 'podcode:lan', op: 'unknown', id: 'p' },
    { type: 'podcode:lan', op: 'relay', id: 'r', host: 'h' },
    { type: 'podcode:lan', id: 'x', ok: false },
  ],
};

const cases = { bodyIdFields: [...BODY_ID_FIELDS], namespace, validate: validateCases, frame: frameCases, cap: capCases, lan };
const text = `${JSON.stringify(cases, null, 1)}\n`;
if (process.argv.includes('--check')) {
  if (fs.readFileSync(path.join(here, 'cases.json'), 'utf8') !== text) {
    console.error('remote-view oracle changed: regenerate cases.json (without --check) and port the change to src/remote_view.rs');
    process.exit(1);
  }
  process.exit(0);
}
fs.writeFileSync(path.join(here, 'cases.json'), text);
console.log(`wrote ${namespace.length} namespace, ${validateCases.length} validate, ${frameCases.length} frame, ${capCases.length} cap cases`);
