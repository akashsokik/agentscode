import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createCommsMcpServer } from '../server/comms/tools.ts';
import { ENGINE_ROOM, roleInstructions } from '../shared/roles.ts';

// ACH-205 (ACH-D185): the SuperAgent and every lead are told, in one line each, to check engine room
// before staffing: engine_usage and the usage field in list_agents (ACH-203).

test('the line says to check engine room before staffing, by the three rules', () => {
  assert.equal(ENGINE_ROOM, 'Engine room: before staffing, check engine_usage or the usage in list_agents; prefer agents whose engine has room, never hand work to one at its limit, and spread large work across engines before one runs out.');
  assert.doesNotMatch(ENGINE_ROOM, /\b[A-Z]{2,5}-[DN]\d+/, 'generic: no decision ids in a prompt');
});

test('the SuperAgent has it as its own line, right after staffing; a lead has it right after finding teammates', () => {
  const superLines = roleInstructions('super').split('\n');
  const s = superLines.indexOf(ENGINE_ROOM);
  assert.ok(s > 0, 'the SuperAgent\'s role has the line');
  assert.match(superLines[s - 1], /^Staffing: call list_agents/);
  assert.equal(superLines.filter(l => l === ENGINE_ROOM).length, 1);

  const leadLines = roleInstructions('lead').split('\n');
  const l = leadLines.indexOf(ENGINE_ROOM);
  assert.ok(l > 0, 'the lead\'s role has the line');
  assert.match(leadLines[l - 1], /^Use list_agents to find available teammates/);
  assert.equal(leadLines.filter(x => x === ENGINE_ROOM).length, 1);

  // Other roles do not staff work.
  for (const role of ['dev', 'reviewer', 'tester', 'scout', 'planner'] as const) assert.ok(!roleInstructions(role).includes(ENGINE_ROOM), role);
});

test('the tools it names are registered for the SuperAgent and for a lead (server/comms/tools.ts)', async () => {
  const named = ENGINE_ROOM.match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? [];
  assert.deepEqual(named, ['engine_usage', 'list_agents']);
  for (const executive of [true, false]) {
    const server = createCommsMcpServer(async () => ({}), { executive });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(clientTransport);
    const tools = (await client.listTools()).tools;
    for (const name of named) assert.ok(tools.some(t => t.name === name), `${name} is registered (${executive ? 'SuperAgent' : 'lead'})`);
    // list_agents really carries the usage the line points to.
    assert.match(tools.find(t => t.name === 'list_agents')!.description ?? '', /usage/);
    await client.close();
  }
});
