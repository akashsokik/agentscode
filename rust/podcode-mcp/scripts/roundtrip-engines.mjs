// ACH-512: frozen engine config shapes -> real Rust stdio MCP -> loopback contract endpoint.
// Engine CLI argument builders are separately covered by cargo test -p engine-host; no providers run.
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import { readCatalog, VARIANTS } from './catalog.mjs';
import { assertListing, launchConfig, withClient } from './client.mjs';

const profiles = JSON.parse(fs.readFileSync(new URL('./engine-profiles.json', import.meta.url), 'utf8'));
const catalog = readCatalog();
const calls = [];
const result = [{ id: 'fixture-agent', name: 'Fixture', engine: 'codex' }];
const token = 'scratch-mcp-contract-token';
const api = http.createServer(async (request, response) => {
  try {
    assert.equal(request.method, 'POST');
    assert.equal(request.url, '/api/comms');
    assert.equal(request.headers.authorization, `Bearer ${token}`);
    let body = '';
    for await (const chunk of request) body += chunk;
    const call = JSON.parse(body);
    assert.equal(call.tool, 'list_agents');
    assert.deepEqual(call.args, {}, 'schema strips unknown input before forwarding');
    calls.push(call);
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ result, podcodeMidTurnMail: 'fixture mail' }));
  } catch (error) {
    response.writeHead(400, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: String(error) }));
  }
});
await new Promise((resolve, reject) => { api.once('error', reject); api.listen(0, '127.0.0.1', resolve); });
const endpoint = `http://127.0.0.1:${api.address().port}/api/comms`;
function substitute(value, values) {
  if (Array.isArray(value)) return value.map(item => substitute(item, values));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, substitute(item, values)]));
  return typeof value === 'string' && Object.hasOwn(values, value) ? values[value] : value;
}
try {
  for (const [engine, profile] of Object.entries(profiles)) for (const variant of Object.keys(VARIANTS)) {
    const expected = launchConfig(variant, endpoint, token);
    const config = substitute(profile, { '@binary': expected.command, '@token': token, '@endpoint': endpoint,
      '@executive': expected.env.PODCODE_EXECUTIVE, '@eyes': expected.env.PODCODE_EYES });
    const server = engine === 'claude' ? config.mcpServers.podcode : engine === 'codex' ? config.mcp_servers.podcode
      : engine === 'orcacode' ? config.podcode : config.mcpServers.find(server => server.name === 'podcode');
    const launch = { command: server.command, args: server.args,
      env: Array.isArray(server.env) ? Object.fromEntries(server.env.map(({ name, value }) => [name, value])) : server.env };
    assert.deepEqual(launch, expected, `${engine}: fixture config retains the launch and role flags`);
    await withClient(`${engine}-${variant}`, launch, async client => {
      await assertListing(client, catalog, variant);
      const before = calls.length;
      const reply = await client.callTool({ name: 'list_agents', arguments: { unexpected: 'removed' } });
      assert.equal(reply.isError, false);
      assert.deepEqual(reply.content, [{ type: 'text', text: JSON.stringify(result) }, { type: 'text', text: 'fixture mail' }]);
      assert.equal(calls.length, before + 1, 'one authenticated call reached the endpoint');
    });
    console.log(`${engine}/${variant}: fixture launch, live catalog, authenticated proxy and mail passed`);
  }
  assert.equal(calls.length, 16);
} finally {
  await new Promise(resolve => api.close(resolve));
}
