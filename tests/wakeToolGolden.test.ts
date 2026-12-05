import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { HttpError } from '../server/errors.ts';
import { wakeTool, type WakeToolAgent } from '../server/wakeTool.ts';
import type { SuperIssue } from '../shared/types.ts';
import { CASES, HOST, ISSUES, REFS } from './fixtures/wakeups/waketool-cases.ts';

// ACH-325 (R11d): the golden table the Rust wake tools (rust/podcode-core/src/wakeups/tool.rs) are
// tested against: for each case, TypeScript's reply or error, the agent after the call (as
// JSON.stringify writes it, so where a field is set or removed counts too), and every host call in
// order (so the Rust asks the same, and as lazily). If wakeTool.ts, the zod inputs or checkbackDelay
// change on purpose, regenerate it (PODCODE_WRITE_GOLDEN=1) and port the change.

const GOLDEN = path.join(import.meta.dirname, 'fixtures', 'wakeups', 'waketool-golden.json');

function table() {
  return CASES.map(c => {
    const agent = structuredClone(c.agent);
    const asked: string[] = [];
    let ids = 0;
    const host = {
      pairedTurn: c.paired === true,
      now: HOST.now,
      forUser: () => (asked.push('forUser'), c.forUser === true),
      newId: () => (asked.push('newId'), `cb-new${++ids}`),
      issueByRef: (ref: string) => {
        asked.push(`issueByRef ${ref}`);
        const issue = ISSUES[REFS[ref]];
        if (!issue) throw new HttpError(404, `No issue ${ref}. Give its id or key (list_issues).`);
        return issue as unknown as SuperIssue;
      },
      issueById: (id: string) => (asked.push(`issueById ${id}`), ISSUES[id] as unknown as SuperIssue | undefined),
      clockTime: (at: number) => (asked.push(`clockTime ${at}`), HOST.times[String(at)] ?? `t${at}`),
    };
    let out: { reply: string } | { status: number; message: string };
    try {
      out = { reply: JSON.stringify(wakeTool(agent as unknown as WakeToolAgent, c.tool, c.args, host)) };
    } catch (err) {
      assert.ok(err instanceof HttpError, `${c.name}: ${(err as Error).message}`);
      out = { status: err.status, message: err.message };
    }
    return { ...c, out, agentAfter: JSON.stringify(agent), asked };
  });
}

test('the wake tool golden table matches what the TypeScript handlers return', () => {
  const now = `${JSON.stringify({ now: HOST.now, issues: ISSUES, refs: REFS, times: HOST.times, cases: table() }, null, 2)}\n`;
  if (process.env.PODCODE_WRITE_GOLDEN === '1') fs.writeFileSync(GOLDEN, now);
  assert.equal(fs.readFileSync(GOLDEN, 'utf8'), now, 'wakeTool.ts, its zod inputs or checkbackDelay changed: regenerate the golden (PODCODE_WRITE_GOLDEN=1) and port the change to rust/podcode-core/src/wakeups/tool.rs');
});
