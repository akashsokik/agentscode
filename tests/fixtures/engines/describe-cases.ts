// ACH-269: the inputs of the describe golden table. tests/engineDescribe.test.ts runs the TypeScript
// functions on them and checks the result against describe-golden.json, which the Rust port
// (rust/engine-host/src/describe.rs) is also tested against, so a tool row reads the same either way.
// Regenerate with: PODCODE_WRITE_GOLDEN=1 node --test tests/engineDescribe.test.ts

export const CWD = '/Users/u/project';

export const TOOL_CASES: { name: string; input: Record<string, unknown> }[] = [
  { name: 'Read', input: { file_path: '/Users/u/project/src/a.ts' } },
  { name: 'Edit', input: { file_path: '/Users/u/project/src/b.ts', old_string: 'one\ntwo', new_string: 'three' } },
  { name: 'MultiEdit', input: { file_path: 'x.ts', edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: 'd' }] } },
  { name: 'Write', input: { file_path: '/Users/u/project/new.md', content: Array.from({ length: 45 }, (_, i) => `line ${i}`).join('\n') } },
  { name: 'NotebookEdit', input: { notebook_path: '/Users/u/project/n.ipynb' } },
  { name: 'Bash', input: { command: 'cd /Users/u/project && npm test -- --watch=false', description: 'Run the tests' } },
  { name: 'Bash', input: { command: 'git   status\n --short' } },
  { name: 'Bash', input: { command: 'x'.repeat(200) } },
  { name: 'Grep', input: { pattern: 'useEffect\\(', path: '/Users/u/project/web' } },
  { name: 'Glob', input: { pattern: '**/*.test.ts' } },
  { name: 'WebFetch', input: { url: 'https://example.com/docs?q=1' } },
  { name: 'WebFetch', input: { url: 'not a url' } },
  { name: 'WebSearch', input: { query: 'rust tokio process kill_on_drop semantics' } },
  { name: 'Task', input: { description: 'Find the flaky test', prompt: 'Look at tests/ and find it.' } },
  { name: 'Agent', input: { description: 'Review', prompt: 'Review the diff.' } },
  { name: 'TodoWrite', input: { todos: [{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }, { content: 'c', status: 'pending' }] } },
  { name: 'AskUserQuestion', input: {} },
  { name: 'ExitPlanMode', input: {} },
  { name: 'mcp__podcode__post_to_channel', input: { channel: '#dev', text: 'Shipped   the\nfix' } },
  { name: 'mcp__podcode__read_channel', input: { channel: '#dev' } },
  { name: 'mcp__podcode__remember', input: { text: 'The user prefers flat UI.' } },
  { name: 'mcp__agentscode__forget', input: { id: 'm-12' } },
  { name: 'mcp__podcode__note_add', input: { project: 'ACH', title: 'Lesson: x' } },
  { name: 'mcp__podcode__decision_add', input: { project: 'ACH', title: 'Use Rust', replaces: 'ACH-D1' } },
  { name: 'mcp__podcode__ref_get', input: { id: 'ACH-D7' } },
  { name: 'mcp__podcode__ref_search', input: { query: 'front door', project: 'ACH' } },
  { name: 'mcp__podcode__browser_open', input: { url: 'https://localhost:5173/app' } },
  { name: 'mcp__podcode__browser_type', input: { ref: 'e12', text: 'hello', submit: true } },
  { name: 'mcp__podcode__send_message', input: { to_agent_id: 'a1', text: 'Hi é ✓ 😀' } },
  { name: 'mcp__other__thing', input: { n: 1, nested: { a: [1, 2], b: null, c: true }, s: 'q"uote' } },
  { name: 'Unknown', input: {} },
];

export const MCP_CASES: { server: string; tool: string; args: Record<string, unknown>; output: string }[] = [
  { server: 'podcode', tool: 'remember', args: { text: 'Note this' }, output: '' },
  { server: 'podcode', tool: 'forget', args: { id: 'm-1' }, output: JSON.stringify({ forgot: { text: 'Old fact' } }) },
  { server: 'podcode', tool: 'forget', args: {}, output: 'not json' },
  { server: 'agentscode', tool: 'browser_click', args: { ref: 'e5' }, output: '' },
  { server: 'podcode', tool: 'send_message', args: { text: 'x' }, output: '' },
  { server: 'stub', tool: 'echo', args: { text: 'x' }, output: 'echo: x' },
];

export const RESULT_TEXT_CASES: unknown[] = [
  'plain',
  [{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }, { type: 'other' }],
  'y'.repeat(4100),
  null,
  42,
];

export const CLIP_CASES: [string, number][] = [
  ['  spaced\n\tout  text ', 40],
  ['abcdefghij', 5],
  ['emoji 😀😀😀 here', 9],
  // A cut through an emoji drops the whole emoji, in TS and in Rust (ACH-332).
  ['abcd😀efg', 6],
  ['', 3],
];
