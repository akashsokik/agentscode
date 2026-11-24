// The demo's screens (ACH-92): each a state of the mock and what the user did, through the real flow.
import { agentLayout, clickButton, clickText, feed, load, mock, typeInto } from './app.mjs';
import { MACHINES, MINI, MINI_NAME, NEW_AGENT, REFUSED, SCRATCH } from './fixture.mjs';

const DIALOG = '[role="dialog"]';
const LISTBOX = '[role="listbox"]';
const HAL = `${MINI}--hal`;

/** New agent from the Agents section's +, then the Mac mini as its machine. */
async function newAgentOnMini(page) {
  await page.click('[aria-label="New agent with no project"]');
  await page.sleep(500);
  await page.click(`${DIALOG} button[aria-label^="Machine:"]`);
  await page.sleep(300);
  await clickText(page, '[role="option"]', MINI_NAME, LISTBOX);
  await page.sleep(300);
}
/** Choose, for the Mac mini's projects list (New agent from the Agents + starts with All projects). */
const choose = page => clickText(page, '[role="radio"]', 'Choose', DIALOG);
/** On to the Mac mini's folder picker, from its projects list. */
async function addFolder(page) {
  await choose(page);
  await clickText(page, '[role="option"]', `Add project on ${MINI_NAME}`, DIALOG);
  await page.sleep(500);
}
/** Adds ~/Workspace/scratch by its path; New agent comes back with it chosen. */
async function addScratch(page) {
  await addFolder(page);
  await typeInto(page, `${DIALOG} input[aria-label="Folder"]`, SCRATCH.path, true);
  await page.sleep(300);
  await clickButton(page, 'Open this folder', DIALOG);
  await page.sleep(500);
  await typeInto(page, `${DIALOG} input[maxlength="24"]`, NEW_AGENT.name);
}
const scrollTo = (page, selector) => page.eval(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({ block: 'center' })`).then(() => page.sleep(250));

export const SCENARIOS = [
  { id: 'machine-list', brief: 'New agent: the Machine row, with this Mac and the paired Macs (one too old, one away)',
    act: async page => { await page.click('[aria-label="New agent with no project"]'); await page.sleep(500); await page.click(`${DIALOG} button[aria-label^="Machine:"]`); await page.sleep(400); } },
  { id: 'no-project', brief: 'The Mac mini chosen, with All projects (no project): it reaches every project there',
    act: async page => { await newAgentOnMini(page); } },
  { id: 'machine-projects', brief: 'Choose: the Mac mini\'s projects, and Add project on it',
    act: async page => { await newAgentOnMini(page); await choose(page); await scrollTo(page, `${DIALOG} [role="listbox"][aria-label="Projects"]`); } },
  { id: 'add-folder', brief: 'Add project on the Mac mini: its folders, in its home',
    act: async page => { await newAgentOnMini(page); await addFolder(page); await clickButton(page, 'Workspace', DIALOG); } },
  { id: 'add-by-path', brief: 'Add project on the Mac mini by its path: ~/Workspace/scratch typed in',
    act: async page => { await newAgentOnMini(page); await addFolder(page); await typeInto(page, `${DIALOG} input[aria-label="Folder"]`, SCRATCH.path, true); await page.sleep(300); } },
  { id: 'name-engine-model', brief: 'Back in New agent with the new project: name, engine and the Mac mini\'s models',
    act: async page => { await newAgentOnMini(page); await addScratch(page); await scrollTo(page, `${DIALOG} button[aria-label^="Model:"]`); await page.click(`${DIALOG} button[aria-label^="Model:"]`); await page.sleep(400); } },
  { id: 'sidebar', brief: 'Created: the new agent in the Mac mini\'s sidebar section, open',
    act: async page => { await newAgentOnMini(page); await addScratch(page); await clickButton(page, 'Create agent', DIALOG); await page.sleep(600); } },
  { id: 'agent-menu', brief: 'A Mac mini agent\'s menu: Remove agent…, as for an agent on this Mac',
    setup: () => { mock.snapshot = { extraProjects: [SCRATCH], extraAgents: [NEW_AGENT] }; }, layout: agentLayout([NEW_AGENT.id]),
    act: async page => { await page.eval(`document.querySelector('[aria-label="Hal actions"]').click()`); await page.sleep(400); } },
  { id: 'remove-confirm', brief: 'The same confirm as for an agent on this Mac: its worktree Keep (the default), Remove or Discard',
    setup: () => { mock.snapshot = { extraProjects: [SCRATCH], extraAgents: [NEW_AGENT] }; }, layout: agentLayout([NEW_AGENT.id]),
    act: async page => { await page.eval(`document.querySelector('[aria-label="Hal actions"]').click()`); await page.sleep(400); await clickText(page, '[role="menuitem"], button', 'Remove agent', '[role="menu"]'); await page.sleep(400); } },
  { id: 'error-unreachable', brief: 'The Mac mini goes away while New agent is open: it says so, and Create waits',
    setup: () => { mock.snapshot = { machines: MACHINES.connected }; },
    act: async page => { await page.click(`[aria-label="New agent on ${MINI_NAME}"]`); await page.sleep(500); await feed(page, { type: 'machines', machines: MACHINES.unreachable }); } },
  { id: 'error-folder-refused', brief: 'A folder the Mac mini refuses (~/Library): it says why, and nothing is added',
    act: async page => { await newAgentOnMini(page); await addFolder(page); await typeInto(page, `${DIALOG} input[aria-label="Folder"]`, REFUSED, true); await page.sleep(400); } },
];

/** Puts the app in a scenario's state. */
export async function show(page, scenario, theme) {
  mock.snapshot = {};
  mock.calls = [];
  scenario.setup?.();
  await load(page, { theme, layout: scenario.layout ?? agentLayout(['ada']) });
  await scenario.act?.(page);
  await page.sleep(300);
}

export { HAL };
