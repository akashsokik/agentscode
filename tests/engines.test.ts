// ACH-543: Codex argv and launch-env vectors now live in native r14_e3d tests.
// This boundary check exercises the shipped MCP binary with a disposable HTTP recorder.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { once } from 'node:events';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

await ensureRustTestBinaries();

test('the native MCP server registers exactly the comms tools and forwards calls', async () => {
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const call = JSON.parse(Buffer.concat(chunks).toString());
    calls.push(call);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, tool: call.tool }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  const transport = new StdioClientTransport({
    command: path.resolve('rust/target/release/podcode-mcp') + (process.platform === 'win32' ? '.exe' : ''),
    env: { PATH: process.env.PATH ?? '', PODCODE_TOKEN: 'tok', PODCODE_TOOLS_URL: `http://127.0.0.1:${port}/api/comms` },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'test', version: '1.0.0' });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    const reference = JSON.parse(fs.readFileSync('tests/fixtures/r14-reference/e3d-ledger.json', 'utf8')) as { toolNameReference: { names: string[] } };
    assert.deepEqual(tools.map(t => t.name).sort(), reference.toolNameReference.names);
    const result = await client.callTool({ name: 'send_message', arguments: { to_agent_id: 'b', text: 'hi' } });
    assert.equal(calls[0].tool, 'send_message');
    assert.equal(calls[0].args.expects_reply, true, 'expects_reply defaults to true');
    assert.match(JSON.stringify(result.content), /send_message/);
  } finally {
    await client.close();
    await transport.close();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
