// The demo's two screens (ACH-116), the same for every variant: the real app at the default 200 px
// sidebar, with the sidebar's own state in the saved layout (ACH-D149 accordion, ACH-D150 order).
import { load, mock } from './app.mjs';
import { MINI, STUDIO } from './fixture.mjs';

const COLUMNS = { sidebar: true, sidebarView: 'agents', rail: true, workspace: false, rightPanel: false, rightView: 'overview', superPanelShown: false, hiddenPanelTabs: [] };
const tab = agentId => ({ id: `t-${agentId}`, content: { kind: 'agent', agentId } });
const layout = (agentId, extra) => ({ tabs: [tab(agentId)], panes: [{ id: 'p1', tabId: `t-${agentId}` }], focused: 'p1', ...COLUMNS, projectId: null, ...extra });

export const SCENARIOS = [
  { id: 'agents', brief: 'Agents open (the default): Cy selected and working, Bo pointed at, Max needs you, Jun unread; Projects, Channels and Machines folded below',
    layout: layout('cy', { openSection: 'agents' }), hover: ['[data-agent-row]', 1] },
  { id: 'machines', brief: 'Machines open: Mac mini with its agents (Dee selected and working), Studio offline and folded; Hal pointed at',
    layout: layout(`${MINI}--dee`, { openSection: 'machines', folded: { [`machine:${STUDIO}`]: true } }), hover: ['[data-agent-row]', 1] },
];

export async function show(page, scenario, theme) {
  mock.snapshot = {};
  await load(page, { theme, layout: scenario.layout });
  await page.eval(`document.activeElement?.blur?.()`);
  if (scenario.hover) await page.hover(...scenario.hover);
  await page.sleep(350);
}
