// The demo's screens (ACH-98): each a state of the mock and what the user did, through the real app.
import { agentLayout, load, mock, typeComposer } from './app.mjs';
import { MINI_ADA } from './fixture.mjs';

const CHIP_REMOTE_ADA = '[data-ref-kind="Agent"]';

export const SCENARIOS = [
  { id: 'picker-all', brief: 'The @ picker on Cy: both Adas and both SuperAgents name their Mac only on the paired Mac\'s; Hal and Kai stay plain',
    layout: agentLayout(['cy']), act: async page => { await typeComposer(page, '@'); } },
  { id: 'picker-clash', brief: '"@Ad": this Mac\'s Ada, and Ada · Mac mini',
    layout: agentLayout(['cy']), act: async page => { await typeComposer(page, 'Ask @Ad'); } },
  { id: 'message-chips', brief: 'A sent message: @Ada, @Ada · Mac mini (each resolved by id when sent) and @Hal, plain',
    layout: agentLayout(['cy']) },
  { id: 'chip-hover', brief: 'The Mac mini Ada\'s chip, pointed at: the same hover card as any chip (ACH-D58)',
    layout: agentLayout(['cy']), act: async page => { await page.hover(CHIP_REMOTE_ADA, 1); await page.sleep(700); } },
  { id: 'sidebar-header', brief: 'Variant (b). Both Adas open: the sidebar lists Ada under Agents and Ada under the Mac mini\'s row, which already names it; the Mac mini\'s tab and pane header say Ada · Mac mini',
    layout: agentLayout(['ada', MINI_ADA], 1) },
  // Variant (a), the user's to pick against (b): D134 read literally, the words added to the nested row by hand. Not in the patch.
  { id: 'sidebar-literal', compare: true, brief: 'Variant (a): "· Mac mini" on the nested row too repeats the row above it and cuts the name',
    layout: agentLayout([MINI_ADA]),
    act: async page => { await page.eval(`(row => row.querySelector('span.flex-1').insertAdjacentHTML('beforeend', '<span data-name-machine data-by-hand class="font-normal text-content/45"> · Mac mini</span>'))([...document.querySelectorAll('[data-machine-group] [data-agent-row]')].find(r => r.textContent.startsWith('Ada')))`); } },
  { id: 'no-clash', brief: 'No clash: this Mac has no Ada, so the Mac mini\'s Ada is plain in the picker, the sidebar and its header',
    setup: () => { mock.snapshot = { clash: false }; }, layout: agentLayout([MINI_ADA, 'cy'], 1), act: async page => { await typeComposer(page, 'Ask @Ad'); } },
];

/** Puts the app in a scenario's state. */
export async function show(page, scenario, theme) {
  mock.snapshot = {};
  mock.calls = [];
  scenario.setup?.();
  await load(page, { theme, layout: scenario.layout ?? agentLayout(['cy']) });
  await scenario.act?.(page);
  await page.sleep(300);
}
