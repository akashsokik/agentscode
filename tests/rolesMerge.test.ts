import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createCommsMcpServer } from '../server/comms/tools.ts';
import { roleInstructions, SUPER_MERGE } from '../shared/roles.ts';

// ACH-222: the SuperAgent merges a passed issue with take_action merge and its issue field (ACH-213), so
// PodCode merges it itself, locked and checked, rather than handing the merge to an agent.

test('the line says to merge a passed issue through take_action with its issue, never by delegating', () => {
  assert.equal(SUPER_MERGE, 'Merge a passed issue with take_action merge and its issue field: PodCode merges it itself, locked, at the commit that passed, and the result comes to you as an update; never hand a merge to an agent with delegate_task.');
  assert.doesNotMatch(SUPER_MERGE, /\b[A-Z]{2,5}-[DN]\d+/, 'generic: no decision ids in a prompt');
});

test('it is the SuperAgent\'s own line, right after review and merge; no other role merges', () => {
  const lines = roleInstructions('super').split('\n');
  const at = lines.indexOf(SUPER_MERGE);
  assert.ok(at > 0, 'the SuperAgent\'s role has the line');
  assert.match(lines[at - 1], /^Every task you send says the outcome/);
  assert.equal(lines.filter(l => l === SUPER_MERGE).length, 1);
  for (const role of ['lead', 'dev', 'reviewer', 'tester', 'scout', 'planner'] as const) assert.ok(!roleInstructions(role).includes(SUPER_MERGE), role);
});

test('take_action is the SuperAgent\'s, with a merge kind and an issue field; the tools the line names are registered', async () => {
  const server = createCommsMcpServer(async () => ({}), { executive: true });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(clientTransport);
  const tools = (await client.listTools()).tools;
  const take = tools.find(t => t.name === 'take_action');
  assert.ok(take, 'take_action is registered');
  const props = (take.inputSchema as { properties?: Record<string, { enum?: string[] }> }).properties ?? {};
  assert.ok('issue' in props, 'take_action has the issue field');
  assert.ok(props.kind?.enum?.includes('merge'), 'and a merge kind');
  for (const name of SUPER_MERGE.match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? []) assert.ok(tools.some(t => t.name === name), `${name} is registered`);
  await client.close();
});
