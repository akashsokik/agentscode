import type { Conversation, PeerMessage } from '../shared/types.ts';

/**
 * Whether a peer message belongs to work the user asked for: its conversation was begun in a turn the
 * user gave an agent (`userStarted`, ALL-D2). The manager's userWork; the Rust core's GlueHost::user_work
 * matches it (rust/podcode-core/testdata/user-work, ACH-472).
 */
export function isUserWork(messages: readonly PeerMessage[], conversations: readonly Conversation[], messageId: string | undefined): boolean {
  const message = messageId ? messages.find(m => m.id === messageId) : undefined;
  return Boolean(message && conversations.find(c => c.id === message.conversationId)?.userStarted);
}
