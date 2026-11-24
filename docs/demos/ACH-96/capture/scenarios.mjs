// The screens (ACH-96 S9.3): a Mac mini agent's live browser tab on this Mac. Each loads the real
// app. The build is fed as the S9.2 socket feeds it: the tab list on the feed (`browserTabs`), then
// the tab's state and a JPEG frame on its /ws/browser socket, and Take over goes out on that socket
// before the Mac mini's answer comes back. The demo build (next.patch) is fed through its hook
// (window.__remoteBrowser), as when it was approved.
import { clickText, load, mock } from './app.mjs';
import { HAL, HOST_TAB, LOCAL_TAB, MINI, MINI_SUPER, TAB, TAB_URL } from './fixture.mjs';

const COLUMNS = { sidebar: true, sidebarView: 'agents', rail: true, workspace: false, rightPanel: false, rightView: 'overview', superPanelShown: false, hiddenPanelTabs: [] };
const HAL_TAB = { id: 't-hal', content: { kind: 'agent', agentId: HAL } };
const BROWSER_TAB = { id: 't-browser', content: { kind: 'browser', id: TAB, url: TAB_URL, agentId: HAL } };
const SUPER_TAB = { id: 't-super', content: { kind: 'agent', agentId: MINI_SUPER } };
const ADA_TAB = { id: 't-ada', content: { kind: 'agent', agentId: 'ada' } };
const ADA_BROWSER = { id: 't-ada-browser', content: { kind: 'browser', id: LOCAL_TAB, url: 'http://localhost:5173/settings', agentId: 'ada' } };
const layout = (tabs, shown) => ({ tabs, panes: [{ id: 'p1', tabId: shown }], focused: 'p1', ...COLUMNS, projectId: null });

/** Hal's tab as the Mac mini knows it. */
const hostTab = (over = {}) => ({ id: HOST_TAB, url: TAB_URL, title: 'Notes', agentId: 'hal', driving: true, paused: false, canGoBack: true, canGoForward: false, loading: false, errors: 0, failure: null, ...over });

/**
 * Hal's tab as the Mac mini streams it: the list on the feed (namespaced, as this Mac's server
 * passes it on), then, when the pane holds its socket, the state and a frame on it.
 */
async function feed(page, { stream = 'live', controller = null, socket = true, tab = {} } = {}) {
  if (await page.eval(`typeof window.__remoteBrowser === 'function'`)) {
    // The demo build, as approved.
    await page.eval(`window.__remoteBrowser(${JSON.stringify(TAB)}, ${JSON.stringify({ stream, frame: '/__frame.png', tab: { ...hostTab(tab), id: TAB, agentId: HAL, paused: controller === 'you' } })})`);
    return page.sleep(400);
  }
  const listed = { ...hostTab({ ...tab, paused: controller !== null }), id: TAB, agentId: HAL };
  await page.eval(`window.__feed(${JSON.stringify({ type: 'browserTabs', machineId: MINI, tabs: [listed] })})`);
  await page.sleep(300);
  if (!socket) return;
  for (let i = 0; i < 30 && !(await page.eval(`Boolean(window.__browserSockets?.[${JSON.stringify(TAB)}]?.readyState === 1)`)); i++) await page.sleep(100);
  const sent = await page.eval(`JSON.stringify(window.__browserSockets?.[${JSON.stringify(TAB)}]?.sent ?? null)`);
  if (sent === 'null') throw new Error('the pane opened no socket to the Mac mini');
  await page.eval(`window.__browserSockets[${JSON.stringify(TAB)}].say(${JSON.stringify({ t: 'state', tab: hostTab({ ...tab, paused: controller !== null }), controller, stream })})`);
  await page.eval(`window.__browserSockets[${JSON.stringify(TAB)}].frame()`);
  await page.sleep(500);
}

/** Take over: the button sends it on the socket; the Mac mini answers that this Mac drives. */
async function takeOver(page) {
  await clickText(page, 'button', 'Take over');
  if (await page.eval(`typeof window.__remoteBrowser === 'function'`)) return;
  const sent = JSON.parse(await page.eval(`JSON.stringify(window.__browserSockets[${JSON.stringify(TAB)}].sent)`));
  if (!sent.some(m => JSON.parse(m).t === 'take-over')) throw new Error(`Take over sent nothing to the Mac mini: ${sent.join(' ')}`);
  await page.eval(`window.__browserSockets[${JSON.stringify(TAB)}].say(${JSON.stringify({ t: 'state', tab: hostTab({ paused: true, driving: false }), controller: 'you', stream: 'live' })})`);
  await page.sleep(400);
}

export const SCENARIOS = [
  { id: 'view', brief: 'Watching: Hal on Mac mini is using its tab, streamed here; Take over',
    layout: layout([HAL_TAB, BROWSER_TAB], 't-browser'), act: page => feed(page) },
  { id: 'take-over', brief: 'Driving after Take over: Hal waits (the existing paused state); the signed-in line; Hand back',
    layout: layout([HAL_TAB, BROWSER_TAB], 't-browser'), act: async page => { await feed(page); await takeOver(page); } },
  { id: 'screenshots', brief: 'A slow link: no frame for 2 s, so a screenshot every 2 s, said in quiet words',
    layout: layout([HAL_TAB, BROWSER_TAB], 't-browser'), act: page => feed(page, { stream: 'screenshots' }) },
  { id: 'unreachable', brief: 'The Mac mini is away: the tab stays open there and shows here again when it answers',
    setup: () => { mock.snapshot = { state: 'unreachable' }; }, layout: layout([HAL_TAB, BROWSER_TAB], 't-browser'), act: page => feed(page, { socket: false }) },
  { id: 'revoked', brief: 'The Mac mini revoked this Mac: its tabs stop showing here',
    setup: () => { mock.snapshot = { state: 'revoked' }; }, layout: layout([HAL_TAB, BROWSER_TAB], 't-browser'), act: page => feed(page, { socket: false }) },
  { id: 'super-absent', brief: 'The Mac mini\'s SuperAgent opened a tab there: it never comes here (ACH-D140); only Hal\'s tab does',
    layout: layout([BROWSER_TAB, SUPER_TAB], 't-super'), act: page => feed(page, { socket: false }) },
  // Not in next.patch (the build adds it; docs/ACH-85-threat-model.md section 12): this Mac's own
  // window while a paired Mac drives one of its agents' tabs. Only the build has it.
  { id: 'host-window', build: true, brief: 'This Mac\'s own window while the M3 laptop drives Ada\'s tab: the driver bar says who took it over, with Hand back',
    setup: () => { mock.snapshot = { host: true }; },
    layout: layout([ADA_TAB, ADA_BROWSER], 't-ada-browser'),
    native: [{ id: LOCAL_TAB, url: 'http://localhost:5173/settings', title: 'Settings', agentId: 'ada', driving: false, paused: true, takenBy: 'M3 laptop', canGoBack: false, canGoForward: false, loading: false, errors: 0, failure: null }] },
];

/** Puts the app in a scenario's state. */
export async function show(page, scenario, theme) {
  mock.snapshot = {};
  mock.calls = [];
  scenario.setup?.();
  await load(page, { theme, layout: scenario.layout, native: scenario.native ?? null });
  await scenario.act?.(page);
  await page.sleep(300);
}
