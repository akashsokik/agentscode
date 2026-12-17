// ACH-555: obsolete home migration and old MCP environment compatibility are retired under PLAN section 7.
// Per-assertion provenance: fixtures/r14-reference/ACH-555-ledger.json.
import assert from 'node:assert/strict';
import test from 'node:test';
import { envVar } from '../electron/dataDir.ts';
import { commsTool, commsToolPattern, currentCommsName, isCommsServer } from '../shared/commsTools.ts';
import { MEMORY_TOOLS, SENDING_TOOLS } from '../web/activity.ts';
import { migrateStorage } from '../web/storageMigration.ts';

test('env settings: the PodCode name first, the AgentsCode name as a fallback', () => {
  assert.equal(envVar('TOKEN', { PODCODE_TOKEN: 'new', AGENTSCODE_TOKEN: 'old' }), 'new');
  assert.equal(envVar('TOKEN', { AGENTSCODE_TOKEN: 'old' }), 'old');
  assert.equal(envVar('TOKEN', {}), undefined);
});

test('the team tools are served as podcode; calls under either name and either form are recognised', () => {
  for (const name of ['mcp__podcode__send_message', 'mcp__agentscode__send_message', 'podcode.send_message', 'agentscode.send_message']) {
    assert.equal(commsTool(name), 'send_message', name);
    assert.ok(SENDING_TOOLS.test(name), name);
  }
  assert.ok(MEMORY_TOOLS.test('mcp__agentscode__remember') && MEMORY_TOOLS.test('mcp__podcode__forget'));
  assert.equal(commsTool('mcp__github__list_prs'), null);
  assert.equal(commsTool('mcp__podcodex__send_message'), null, 'a different server is not ours');
  assert.equal(currentCommsName('mcp__agentscode__remember'), 'mcp__podcode__remember');
  assert.equal(currentCommsName('Bash'), 'Bash');
  assert.ok(isCommsServer('agentscode') && isCommsServer('podcode') && !isCommsServer('github'));
  assert.ok(commsToolPattern('ref_get').test('agentscode.ref_get'));
});

test('localStorage: agentscode keys are copied to podcode names, never overwriting, and the old ones stay', () => {
  const data = new Map<string, string>([
    ['agentscode:layout', '{"tabs":[]}'],
    ['agentscode.commsSeen', '5'],
    ['agentscode:theme', 'light'],
    ['podcode:theme', 'dark'],
    ['other', 'x'],
  ]);
  const storage = {
    get length() { return data.size; },
    key: (i: number) => [...data.keys()][i] ?? null,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => { data.set(k, v); },
  };
  assert.equal(migrateStorage(storage), 2);
  assert.equal(data.get('podcode:layout'), '{"tabs":[]}');
  assert.equal(data.get('podcode.commsSeen'), '5');
  assert.equal(data.get('podcode:theme'), 'dark', 'an existing PodCode value wins');
  assert.equal(data.get('agentscode:layout'), '{"tabs":[]}', 'the old key stays, for an older build');
  assert.equal(migrateStorage(storage), 0, 'idempotent');
});
