import type { ChannelPost } from '../../shared/types.ts';

/** Resolve old reply chains as well as explicit thread ids, without crossing channel boundaries. */
export function threadRoot(posts: ReadonlyMap<string, ChannelPost>, id: string, channelId: string): ChannelPost | undefined {
  const seen = new Set<string>();
  let current = id;
  while (!seen.has(current)) {
    seen.add(current);
    const post = posts.get(current);
    if (!post || post.channelId !== channelId || post.kind === 'event') return undefined;
    const parent = post.threadId ?? post.inReplyTo;
    if (!parent) return post;
    current = parent;
  }
  return undefined;
}

/** Keep recent posts in first-seen order, including the older roots needed to display their threads. */
export function withThreadRoots(posts: ChannelPost[], limit: number): ChannelPost[] {
  const recent = posts.slice(-limit);
  const ids = new Set(recent.map(p => p.id));
  const byId = new Map(posts.map(p => [p.id, p]));
  for (const post of recent) {
    const root = threadRoot(byId, post.id, post.channelId);
    if (root) ids.add(root.id);
  }
  return posts.filter(p => ids.has(p.id));
}

/** A member still answering in a thread (ACH-191), and the post it answers. */
export interface ThreadAnswer {
  agentId: string;
  name: string;
  status: 'queued' | 'working';
  post: ChannelPost;
}

/**
 * Members still answering in a thread (ACH-191): a queued or working delivery on its root or one of
 * its replies, once each (working wins over queued), oldest post first. Agents in `skipAgents` (the
 * reader, the one who asked it) and posts in `skipPosts` (those a prompt already names) are left out.
 */
export function answeringInThread(posts: readonly ChannelPost[], rootId: string, skipAgents: ReadonlySet<string>, skipPosts: ReadonlySet<string> = new Set()): ThreadAnswer[] {
  const found = new Map<string, ThreadAnswer>();
  for (const post of posts) {
    if ((post.id !== rootId && post.threadId !== rootId) || skipPosts.has(post.id)) continue;
    for (const d of post.to) {
      if (skipAgents.has(d.agentId) || (d.status !== 'queued' && d.status !== 'working')) continue;
      const known = found.get(d.agentId);
      if (!known || (known.status === 'queued' && d.status === 'working')) found.set(d.agentId, { agentId: d.agentId, name: d.name, status: d.status, post });
    }
  }
  return [...found.values()];
}
