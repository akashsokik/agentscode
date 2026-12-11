// ACH-536: guards, files and image assertions already run in contract/http.test.ts.
// resolveInside's boundary assertions now run in native r14_e3c/changes_status.rs.
// Keep the end-to-end stdio identity case here, with the native MCP bridge and core.
import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { startRust } from './contract/target.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

await ensureRustTestBinaries();

test('the stdio comms MCP server reaches the IDE as the calling agent', async () => {
  const t = await startRust();
  try {
    const project = await t.api.addProject({ path: t.dir('site') });
    const ada = await t.api.createAgent({ name: 'Ada', engine: 'claude', projectId: project.id });
    const bo = await t.api.createAgent({ name: 'Bo', engine: 'codex', projectId: project.id });
    await t.api.send(ada.id, 'Talk to Bo');
    const turn = await t.engines.nextTurn({ engine: 'claude' });
    assert.ok(turn.token, 'the stub engine received Ada\'s actual comms token');
    const transport = new StdioClientTransport({
      command: path.resolve(import.meta.dirname, '../rust/target/release', process.platform === 'win32' ? 'podcode-mcp.exe' : 'podcode-mcp'),
      args: [],
      env: { PODCODE_TOKEN: turn.token, PODCODE_TOOLS_URL: `${t.base}/api/comms`, PATH: process.env.PATH ?? '' },
      stderr: 'pipe',
    });
    const client = new Client({ name: 'agent', version: '1.0.0' });
    try {
      await client.connect(transport);
      const listed = await client.callTool({ name: 'list_agents', arguments: {} });
      const roster = JSON.parse((listed.content as { text: string }[])[0].text) as { id: string }[];
      assert.deepEqual(roster.map(r => r.id), [bo.id]);
      const sent = await client.callTool({ name: 'send_message', arguments: { to_agent_id: bo.id, text: 'Hello from Ada' } });
      // MCP CallToolResult defaults an omitted isError to false (SDK types.js).
      // ACH-536: protocol-equivalent success; preserve rejection of a true error flag.
      assert.equal(sent.isError ?? false, false);
      const messages = (await t.api.state()).messages as { fromAgentId: string; text: string }[];
      assert.equal(messages.at(-1)?.fromAgentId, ada.id);
      assert.equal(messages.at(-1)?.text, 'Hello from Ada');
    } finally {
      try { await client.close(); } finally { await transport.close(); }
    }
  } finally { await t.stop(); }
});
