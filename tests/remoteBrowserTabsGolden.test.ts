import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { remoteBrowserTabs } from '../shared/remoteBrowser.ts';
import type { BrowserTabState } from '../shared/browser.ts';

// ACH-378: which of main's browser tabs a paired machine sees, and as what (shared/remoteBrowser.ts),
// for the Rust browser family (core_routes::routes::remote_browser_tabs, replayed in
// rust/podcode-core/src/families/browser_tests.rs). Regenerate with PODCODE_WRITE_GOLDEN=1.

const GOLDEN = path.join(import.meta.dirname, '..', 'rust', 'podcode-core', 'fixtures', 'browser', 'tabs.json');

const agents = [{ id: 'a1', role: 'dev' }, { id: 's1', role: 'super' }, { id: 'a2' }];
const tabs = [
  { id: 't1', agentId: 'a1', url: 'https://x', title: 'X', takenBy: 'device-1', loading: false },
  { id: 't2', agentId: 's1', url: 'https://super' },
  { id: 't3', url: 'https://user' },
  { id: 't4', agentId: '', url: 'https://empty' },
  { id: 't5', agentId: 'gone', url: 'https://gone' },
  { id: 't6', agentId: 'a2', url: 'https://norole', takenBy: null },
] as unknown as BrowserTabState[];

test('the browser-tabs golden matches remoteBrowserTabs', () => {
  const now = `${JSON.stringify({ agents, tabs, visible: remoteBrowserTabs(tabs, agents as unknown as Parameters<typeof remoteBrowserTabs>[1]) }, null, 2)}\n`;
  if (process.env.PODCODE_WRITE_GOLDEN === '1') {
    fs.mkdirSync(path.dirname(GOLDEN), { recursive: true });
    fs.writeFileSync(GOLDEN, now);
  }
  assert.equal(fs.readFileSync(GOLDEN, 'utf8'), now, 'remoteBrowserTabs changed: regenerate the golden (PODCODE_WRITE_GOLDEN=1)');
});
