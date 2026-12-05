import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { batchPrompt, delegationText, deliveryPrompt, issueHandoff, midTurnPrompt, reportText, sidePrompt } from '../server/comms/mailbox.ts';
import { commitsIn, issueNewsLine, mailIssueKeys, movedSince, plainMail, withoutDecisionHint } from '../server/comms/staleMail.ts';
import { issueBranchName, issueKeysIn } from '../shared/issueKeys.ts';
import type { Delegation, PeerMessage, Report, SuperIssue } from '../shared/types.ts';
import { BRANCH_TITLES, CODES, COMMIT_TEXTS, DELEGATIONS, ISSUES, KEY_TEXTS, MESSAGES, NEWS, NOTES, REPORTS } from './fixtures/mail/text-cases.ts';

// ACH-270 (R11a): the golden table the Rust port of the mail texts, staleMail and the issue-key
// matchers (rust/podcode-core/src/state/texts.rs) is tested against. If they change on purpose,
// regenerate it (PODCODE_WRITE_GOLDEN=1) and the Rust test shows what to port.

const GOLDEN = path.join(import.meta.dirname, 'fixtures', 'mail', 'text-golden.json');

function table() {
  const messages = MESSAGES as unknown as PeerMessage[];
  const issues = ISSUES as unknown as SuperIssue[];
  return {
    codes: CODES,
    keys: KEY_TEXTS.map(text => ({ text, all: issueKeysIn(text), known: issueKeysIn(text, CODES) })),
    branches: BRANCH_TITLES.map(title => ({ title, branch: issueBranchName('ACH-9', title) })),
    commits: COMMIT_TEXTS.map(text => ({ text: text ?? null, commits: commitsIn(text) })),
    issues,
    moved: issues.flatMap(issue => [0, 10, 25].map(ts => ({ key: issue.key, ts, clause: movedSince(issue, ts) }))),
    news: NEWS.map(n => ({ ...n, line: issueNewsLine(n.keys, n.ts, issues) })),
    delegations: DELEGATIONS.map(d => ({ ...d, text: delegationText(d.delegation as Delegation, d.hint), handoff: (d.delegation as Delegation).issue ? issueHandoff((d.delegation as Delegation).issue!) : null })),
    reports: REPORTS.map(r => ({ ...r, text: reportText(r.delegation as Delegation, r.report as unknown as Report) })),
    messages: messages.map(m => ({
      message: m, plain: plainMail(m), keys: mailIssueKeys(m, CODES), withoutHint: withoutDecisionHint(m.text),
      delivery: deliveryPrompt(m), deliveryWithNews: deliveryPrompt(m, 'NEWS LINE'), side: sidePrompt(m),
    })),
    batches: [messages.slice(0, 2), messages.slice(0, 4), [messages[0]], [messages[3], messages[0]]].map(list => ({
      ids: list.map(m => m.id), text: batchPrompt(list, m => (m.id === 'm2' ? 'NEWS FOR m2' : null)),
    })),
    midTurn: NOTES.flatMap(notes => [false, true].map(userTurn => ({ notes, userTurn, text: midTurnPrompt(messages.slice(0, 3), notes, userTurn) }))),
  };
}

test('the mail texts golden table matches what the TypeScript functions produce', () => {
  const now = `${JSON.stringify(table(), null, 2)}\n`;
  if (process.env.PODCODE_WRITE_GOLDEN === '1') fs.writeFileSync(GOLDEN, now);
  assert.equal(fs.readFileSync(GOLDEN, 'utf8'), now, 'the mail texts changed: regenerate the golden (PODCODE_WRITE_GOLDEN=1) and port the change to rust/podcode-core/src/state/texts.rs');
});
