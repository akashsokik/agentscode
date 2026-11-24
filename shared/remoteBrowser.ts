/**
 * A Mac's agent browser tabs seen from a paired Mac (ACH-96, ACH-D131, ACH-D140;
 * docs/ACH-96-remote-browser.md). The rules both Macs and the page share, without Node or Electron.
 */
import type { BrowserTabState } from './browser.ts';

/** The fields of an agent `remoteBrowserTabs` needs. */
export interface TabOwner {
  id: string;
  role: string;
}

/**
 * Whether a paired device may see and stream this tab (section 4, rules 1 and 2): an agent's tab,
 * of an agent this Mac has, that is not the SuperAgent. The user's own tabs (no agent) and the
 * SuperAgent's never leave this Mac. The tab list, the feed and the stream socket all ask this.
 */
export function remoteTabAllowed(tab: Pick<BrowserTabState, 'agentId'>, agents: readonly TabOwner[]): 'ok' | 'not-an-agent-tab' | 'super-not-allowed' {
  if (!tab.agentId) return 'not-an-agent-tab';
  const owner = agents.find(agent => agent.id === tab.agentId);
  if (!owner) return 'not-an-agent-tab';
  return owner.role === 'super' ? 'super-not-allowed' : 'ok';
}

/** A tab as a paired device sees it: without who took it over here (that is this Mac's list of devices). */
export function remoteTabState(tab: BrowserTabState): BrowserTabState {
  const { takenBy: _takenBy, ...rest } = tab;
  return rest;
}

/** The tabs a paired device may see, as it sees them. */
export function remoteBrowserTabs(tabs: Iterable<BrowserTabState>, agents: readonly TabOwner[]): BrowserTabState[] {
  return [...tabs].filter(tab => remoteTabAllowed(tab, agents) === 'ok').map(remoteTabState);
}
