import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { approvalTitle, clip, mcpSummary, toolActivity, toolDetail, toolResultText, toolSummary } from '../server/agents/describe.ts';
import { CLIP_CASES, CWD, MCP_CASES, RESULT_TEXT_CASES, TOOL_CASES } from './fixtures/engines/describe-cases.ts';

// ACH-269 (R10): the golden table the Rust port of describe.ts (rust/engine-host/src/describe.rs) is
// tested against. It holds what the TypeScript functions produce now; if they change on purpose,
// regenerate it (PODCODE_WRITE_GOLDEN=1) and the Rust test shows what to port.

const GOLDEN = path.join(import.meta.dirname, 'fixtures', 'engines', 'describe-golden.json');

function table() {
  return {
    cwd: CWD,
    tools: TOOL_CASES.map(({ name, input }) => ({ name, input, activity: toolActivity(name, input), summary: toolSummary(name, input, CWD), detail: toolDetail(name, input, CWD), approvalTitle: approvalTitle(name, input, CWD) })),
    mcp: MCP_CASES.map(c => ({ ...c, summary: mcpSummary(c.server, c.tool, c.args, c.output) })),
    resultText: RESULT_TEXT_CASES.map(content => ({ content, text: toolResultText(content) })),
    clip: CLIP_CASES.map(([text, max]) => ({ text, max, clipped: clip(text, max) })),
  };
}

test('the describe golden table matches what the TypeScript functions produce', () => {
  const now = `${JSON.stringify(table(), null, 2)}\n`;
  if (process.env.PODCODE_WRITE_GOLDEN === '1') fs.writeFileSync(GOLDEN, now);
  assert.equal(fs.readFileSync(GOLDEN, 'utf8'), now, 'describe.ts changed: regenerate the golden (PODCODE_WRITE_GOLDEN=1) and port the change to rust/engine-host/src/describe.rs');
});
