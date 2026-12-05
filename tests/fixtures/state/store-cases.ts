// ACH-270 (R11a): the cases the Store golden table is built from (tests/storeGolden.test.ts). Each
// is a data folder as files (state.json as text, so odd number forms survive, and channel JSONL),
// plus posts saved after the load. The table holds what the TypeScript Store makes of them: the
// state.json it writes, each channel's posts in memory and each channel file afterwards.

export interface StoreCase {
  name: string;
  /** state.json's text; undefined for a data folder without one. */
  state?: string;
  /** channels/<id>.jsonl's text, by channel id. */
  posts?: Record<string, string>;
  /** Posts saved (savePost) after the load, in order. */
  save?: object[];
  /**
   * Long cases without a long table: `"<messages>"` in state stands for this many filler messages, and
   * `<posts>` in a channel's text for this many filler post lines. The table writes each filler
   * record in its outputs as `#<n>` (shrink), so it still shows which ones were kept.
   */
  fill?: { messages?: number; posts?: number };
}

/** Filler message n: every third its own conversation, the rest conversation c0. */
export const fillMessage = (n: number) => ({ id: `m${n}`, conversationId: `c${n % 3 === 0 ? n : 0}`, ts: n });
/** Filler post n, in channel `big`. */
export const fillPost = (n: number) => ({ id: `p${n}`, channelId: 'big' });

/** The case's files with its filler put in. */
export function filled(c: StoreCase): { state?: string; posts: Record<string, string> } {
  const messages = JSON.stringify(Array.from({ length: c.fill?.messages ?? 0 }, (_, i) => fillMessage(i)));
  const posts = Array.from({ length: c.fill?.posts ?? 0 }, (_, i) => `${JSON.stringify(fillPost(i))}\n`).join('');
  return {
    state: c.state?.replace('"<messages>"', messages),
    posts: Object.fromEntries(Object.entries(c.posts ?? {}).map(([id, text]) => [id, text.replace('<posts>', posts)])),
  };
}

/** Each filler record's JSON in `text` as `#<n>`, in order (one pass: outputs keep the filler's order). */
export function shrink(text: string, c: StoreCase): string {
  const records = [
    ...Array.from({ length: c.fill?.messages ?? 0 }, (_, i) => [JSON.stringify(fillMessage(i)), `#${i}`]),
    ...Array.from({ length: c.fill?.posts ?? 0 }, (_, i) => [JSON.stringify(fillPost(i)), `#${i}`]),
  ];
  let out = '';
  let at = 0;
  for (const [json, mark] of records) {
    const found = text.indexOf(json, at);
    if (found === -1) continue;
    out += text.slice(at, found) + mark;
    at = found + json.length;
  }
  return out + text.slice(at);
}

const post = (id: string, channelId: string, extra: object = {}) => ({ id, channelId, ts: 1, from: 'user', fromName: 'You', kind: 'post', text: id, to: [], ...extra });
const line = (o: object) => `${JSON.stringify(o)}\n`;


export const STORE_CASES: StoreCase[] = [
  { name: 'no state.json' },
  { name: 'empty object', state: '{}' },
  {
    name: 'numbers, strings and fields this build does not know',
    state: `{"version":1,"later":{"kept":false},"projects":[{"id":"p1","name":"P\\u0001 \\u2028 é 😀 \\"q\\" \\\\","path":"/x","n":1.0,"big":1e21,"bigger":1e20,"small":0.0000001,"smaller":0.000001,"neg":-0.0,"huge":12345678901234567890,"sum":0.30000000000000004,"exp":2.5E+300,"zeroes":[0,0.0,-0,1.50],"unknown":{"b":1,"a":[null,true]}}],"agents":[{"id":"a1","name":"Ada","projectIds":["p1"],"extra":"\\t\\n\\r\\b\\f\\u001f"}]}`,
  },
  {
    name: 'every project-choice migration',
    state: JSON.stringify({
      projects: [{ id: 'p1' }, { id: 'p2' }],
      agents: [
        { id: 'every', projectIds: null, projectId: 'p1' },
        { id: 'list', name: 'List', projectIds: ['p2', 'p1', 'p2'] },
        { id: 'legacy-null', projectId: null },
        { id: 'legacy-id', projectId: 'p9' },
        { projectId: 'no-project', id: 'legacy-none' },
        { id: 'blank-in-list', projectIds: ['p1', ''], projectId: 'p2' },
        { id: 'damaged-missing', projectIds: 'p1', projectId: 'p9' },
        { id: 'damaged-legacy-list', projectIds: 7, projectId: ['p1', 'p1', ''] },
        { id: 'damaged-two', projectIds: {}, projectId: ['p1', 'p2'] },
        { id: 'nothing' },
        { id: 'empty-list', projectIds: [] },
      ],
    }),
  },
  {
    name: 'settings: an old file with no wake cap',
    state: JSON.stringify({ settings: { superMaxWakesPerHour: 0, later: [1], messageLimit: 3, superAutonomy: 'bold', superAskFirst: { forcePush: false, deleteData: 'no', extra: true }, superPaused: 'yes' } }),
  },
  { name: 'settings: zero wake cap already unlimited', state: JSON.stringify({ settings: { superMaxWakesPerHour: 0, wakeCapZeroIsUnlimited: true, superAutonomy: 'ask', superPaused: true, superAskFirst: null } }) },
  { name: 'settings: null', state: '{"settings":null,"messages":null,"conversations":null}' },
  {
    name: 'superPending: invalid entries dropped, newest 100 kept',
    state: JSON.stringify({
      superPending: [
        null, { agentId: 'a', key: 'k', text: 't' }, { agentId: 1, key: 'k', text: 't', at: 1 }, { agentId: 'a', key: 'k', text: 't', at: '1' },
        ...Array.from({ length: 105 }, (_, i) => ({ at: i, agentId: 'a', key: `k${i}`, text: 't', more: i % 2 === 0 })),
      ],
    }),
  },
  { name: 'superPending not a list', state: '{"superPending":{"agentId":"a"}}' },
  {
    name: 'messages past the cap, conversations pruned',
    fill: { messages: 2010 },
    state: JSON.stringify({
      messages: '<messages>',
      conversations: [{ id: 'c0', createdAt: 0 }, { id: 'c3', createdAt: 3 }, { id: 'c9', createdAt: 9 }, { id: 'c15', createdAt: 15 }, { id: 'gone', createdAt: 5 }, { id: 'new', createdAt: 10 }, { id: 'old', createdAt: 9.5 }],
    }),
  },
  {
    name: 'channels: posts, a torn line, old reply chains',
    state: JSON.stringify({ channels: [{ id: 'ch1', name: 'one', memberIds: [] }, { id: 'ch2', name: 'two' }, { id: 'ch3', name: 'empty' }] }),
    posts: {
      ch1: line(post('r', 'ch1')) + line(post('x', 'ch1', { inReplyTo: 'r' })) + line(post('y', 'ch1', { inReplyTo: 'x' })) + line(post('r', 'ch1', { text: 'edited' }))
        + line(post('e', 'ch1', { kind: 'event', inReplyTo: 'r' })) + line(post('t', 'ch1', { threadId: 'r' })) + line(post('other', 'ch1', { inReplyTo: 'elsewhere' }))
        + line(post('empty-thread', 'ch1', { threadId: '', inReplyTo: 'r' })) + '{"id":"torn","chan',
      ch2: line(post('a', 'ch2')) + line(post('b', 'ch2', { inReplyTo: 'a', ts: 1.0e-7 })) + '\n\n',
    },
    save: [post('new', 'ch1', { threadId: 'r' }), post('x', 'ch1', { text: 'x again', threadId: 'r' }), post('fresh', 'ch9', { meta: { costUsd: 0.1 + 0.2 } })],
  },
  {
    name: 'channels: past the post cap, old roots kept',
    state: JSON.stringify({ channels: [{ id: 'big' }] }),
    posts: { big: line({ id: 'root', channelId: 'big' }) + '<posts>' + line({ id: 'late', channelId: 'big', threadId: 'root' }) },
    save: [{ id: 'q', channelId: 'big', inReplyTo: 'p0' }],
    fill: { posts: 1002 },
  },
  { name: 'unparseable state.json', state: '{"agents":[' },
];
