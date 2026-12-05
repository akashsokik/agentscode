// Real rmcp stdio round trips, with one config shape per consuming engine; scratch manager and loopback API only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { harness, settle } from '../../../tests/helpers.ts';
import { Hub } from '../../../server/hub.ts';
import { createServer } from '../../../server/app.ts';
import { OPEN_AUTH } from '../../../server/userAuth.ts';
import { createCommsMcpServer, commsMcpConfig, codexCommsConfig } from '../../../server/comms/tools.ts';
import { orcacodeMcpConfig } from '../../../server/agents/orcacode.ts';
import { antigravityMcpServers } from '../../../server/agents/antigravity.ts';
import { Client } from '../../../node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { InMemoryTransport } from '../../../node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js';
import { StdioClientTransport } from '../../../node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js';

const binary = path.resolve('rust/target/debug/podcode-mcp');
const h = harness();
h.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
const superAgent = await h.manager.createSuper();
h.manager.send(superAgent.id, 'scratch MCP round-trip');
await settle();
const token = h.runner(superAgent.id).ctx.commsToken;
assert(token, 'scratch SuperAgent runner must have a real MCP token');
h.manager.addIssue({ text: 'MCP round trip scratch issue' });
const api = createServer(h.manager, new Hub(), { auth: OPEN_AUTH }).listen(0, '127.0.0.1');
await new Promise(resolve => api.once('listening', resolve));
const endpoint = `http://127.0.0.1:${api.address().port}/api/comms`;
try {
  const tsServer = createCommsMcpServer((tool, args) => h.manager.commsCall(token, tool, args), { executive: true, eyes: true });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const ts = new Client({ name: 'ts-reference', version: '1' });
  await Promise.all([tsServer.connect(serverTransport), ts.connect(clientTransport)]);
  const expected = await ts.callTool({ name: 'list_agents', arguments: {} });
  for (const engine of ['claude', 'codex', 'orcacode', 'antigravity']) {
    const superExec = engine === 'claude';
    const eyes = superExec;
    const config = commsMcpConfig(token, superExec, eyes);
    if (engine === 'codex') assert.ok(codexCommsConfig(token, superExec, eyes).includes(config.command));
    if (engine === 'orcacode') assert.equal(JSON.parse(orcacodeMcpConfig(token, superExec, eyes)).podcode.command, config.command);
    if (engine === 'antigravity') assert.equal(antigravityMcpServers(token, superExec, eyes)[0].command, config.command);
    const home = fs.mkdtempSync(path.join(os.tmpdir(), `podcode-mcp-${engine}-`));
    const transport = new StdioClientTransport({ command: binary, args: [], cwd: home,
      env: { ...process.env, HOME: home, USERPROFILE: home, PODCODE_TOKEN: token, PODCODE_TOOLS_URL: endpoint,
        PODCODE_EXECUTIVE: superExec ? '1' : '0', PODCODE_EYES: eyes ? '1' : '0' }, stderr: 'inherit' });
    const rust = new Client({ name: `${engine}-rust-mcp`, version: '1' });
    await rust.connect(transport);
    const listing = await rust.listTools();
    assert(listing.tools.some(tool => tool.name === 'list_agents'));
    assert.equal(listing.tools.some(tool => tool.name === 'list_issues'), superExec);
    assert.equal(listing.tools.some(tool => tool.name === 'browser_click'), !superExec);
    assert.equal(listing.tools.some(tool => tool.name === 'browser_eval'), !superExec);
    const result = await rust.callTool({ name: 'list_agents', arguments: {} });
    assert.deepEqual(result.content, expected.content, `${engine} result must match TS MCP`);
    await rust.close(); fs.rmSync(home, { recursive: true, force: true });
    console.log(`${engine}: registered config, tools/list and list_agents response match TS MCP`);
  }
  await ts.close(); await tsServer.close();
} finally { await h.manager.shutdown(); await new Promise(resolve => api.close(resolve)); }
