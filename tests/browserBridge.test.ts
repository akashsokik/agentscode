import assert from 'node:assert/strict';
import test from 'node:test';
import { browserScreenshot, presentTool } from '../web/toolPresentation.ts';
import { nativeCases } from './fixtures/r14-reference/native560.ts';

// The contract suite exercises the browser socket, caller credentials and plan-only restrictions.
nativeCases('browserBridge');

test('browser calls read as short rows, and a screenshot row finds its file', () => {
  assert.deepEqual(presentTool({ name: 'mcp__podcode__browser_open', summary: 'localhost:3000/login', status: 'ok' }), { action: 'Opened', target: 'localhost:3000/login' });
  assert.deepEqual(presentTool({ name: 'agentscode.browser_snapshot', summary: 'agentscode.browser_snapshot', status: 'ok' }), { action: 'Read page', target: '' });
  const clicked = { name: 'mcp__podcode__browser_click', summary: 'e12', status: 'ok' as const, output: JSON.stringify({ url: 'http://localhost:3000/', title: 'Home', input: 'synthetic' }) };
  assert.deepEqual(presentTool(clicked), { action: 'Clicked', target: 'e12 (synthetic input)' });
  assert.deepEqual(presentTool({ ...clicked, output: JSON.stringify({ url: 'x', title: 'y', input: 'trusted' }) }), { action: 'Clicked', target: 'e12' });
  const shot = { name: 'mcp__podcode__browser_screenshot', summary: 't1', status: 'ok' as const, output: JSON.stringify({ path: '/Users/me/.agentscode/agents/x/browser/2026-11-08T13-00-00-000Z-t1.png', width: 1280, height: 800 }) };
  assert.equal(browserScreenshot(shot), '2026-11-08T13-00-00-000Z-t1.png');
  assert.equal(browserScreenshot({ ...shot, status: 'error' }), null);
  assert.equal(browserScreenshot({ ...shot, output: JSON.stringify({ path: '/x/../../etc/passwd' }) }), null);
});

test('a snapshot reads a run of one-word text pieces as one line', async () => {
  const { formatAXTree } = await import('../shared/browser.ts');
  const node = (id: string, role: string, name: string, childIds: string[] = [], parentId?: string) => ({ nodeId: id, role: { value: role }, name: { value: name }, childIds, parentId });
  const words = ['Paris', 'offers', 'modern', 'hotels.'];
  const nodes = [
    node('root', 'RootWebArea', 'Page', ['p'], undefined),
    node('p', 'paragraph', '', [...words.map((_, i) => `w${i}`), 'a', 'w9'], 'root'),
    ...words.map((w, i) => node(`w${i}`, 'StaticText', w, [], 'p')),
    { ...node('a', 'link', 'More', [], 'p'), backendDOMNodeId: 7 },
    node('w9', 'StaticText', 'after the link', [], 'p'),
  ];
  const { text } = formatAXTree(nodes, 10_000);
  assert.equal(text, [
    '- RootWebArea "Page"',
    '  - paragraph',
    '    - StaticText "Paris offers modern hotels."',
    '    - link "More" [e1]',
    '    - StaticText "after the link"',
  ].join('\n'));
});
