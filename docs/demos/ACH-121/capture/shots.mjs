// Screenshots of the bot avatars (ACH-121, ACH-D158) in the real app, from a vite build of the branch with the
// demo data in fixture.mjs: every place an avatar shows, in dark and light, and close-ups. Chrome
// headless on CDP_PORT (default 9421), with its own profile; no PodCode server runs.
//   npx vite build --outDir /tmp/ach121b-dist --emptyOutDir
//   node docs/demos/ACH-121/capture/shots.mjs /tmp/ach121b-dist [only-id]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { load, mock, typeComposer } from './app.mjs';
import { openApp } from './app.mjs';

const demo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.resolve(process.argv[2] ?? '/tmp/ach121b-dist');
const only = process.argv[3];
const page = await openApp(dist, Number(process.env.CDP_PORT ?? 9421));

const COLUMNS = { sidebar: true, sidebarView: 'agents', rail: true, workspace: false, rightPanel: false, rightView: 'overview', superPanelShown: false, hiddenPanelTabs: [] };
const tab = (id, content) => ({ id, content });
const one = (t, extra = {}) => ({ tabs: [t], panes: [{ id: 'p1', tabId: t.id }], focused: 'p1', ...COLUMNS, projectId: null, ...extra });
const agentTab = id => tab(`t-${id}`, { kind: 'agent', agentId: id });

const SCREENS = [
  { id: 'home', brief: 'Home: the crew row (34 px, the SuperAgent 40 px) and the agent rows; the sidebar\'s Agents at 20 px',
    // On first load the app opens the most recently active agent (App.tsx); closing its tab shows Home.
    layout: { tabs: [], panes: [{ id: 'p1', tabId: null }], focused: 'p1', ...COLUMNS, projectId: null, openSection: 'agents' },
    after: async () => { await page.eval(`document.querySelector('button[aria-label^="Close "]')?.click()`); await page.sleep(400); } },
  { id: 'transcript', brief: 'Cy\'s transcript: Kai\'s message as a prompt, the turn lines (22 px), the turn row (14 px); the right panel\'s overview',
    layout: one(agentTab('cy'), { openSection: 'agents', rightPanel: true, rightView: 'overview' }), after: () => toTop() },
  { id: 'approval-mention', brief: 'Mo waits on an approval (22 px); the composer\'s @ picker (14 px)',
    layout: one(agentTab('mo'), { openSection: 'agents' }), after: async () => { await typeComposer(page, '@'); } },
  { id: 'comms', brief: 'Comms: the conversations and their messages',
    layout: one(tab('t-comms', { kind: 'comms', conversationId: 'cv1' }), { openSection: 'agents' }) },
  { id: 'channel', brief: '#reviews: posts, the thread\'s replies and the members; Channels open in the sidebar',
    layout: one(tab('t-reviews', { kind: 'channel', channelId: 'c-reviews' }), { openSection: 'channels' }) },
  { id: 'channel-thread', brief: '#reviews with the thread open: Ivy\'s and Kai\'s replies',
    layout: one(tab('t-reviews', { kind: 'channel', channelId: 'c-reviews' }), { openSection: 'channels' }),
    after: async () => { await page.eval(`[...document.querySelectorAll('button')].find(b => /2 replies/.test(b.textContent))?.click()`); await page.sleep(500); } },
  { id: 'projects', brief: 'Projects open: each project\'s agents on its row',
    layout: one(agentTab('gus'), { openSection: 'projects' }) },
  { id: 'machines', brief: 'Machines open: the paired machine\'s agents',
    layout: one(agentTab('cy'), { openSection: 'machines' }) },
  { id: 'palette', brief: 'The command palette (Mod+K) listing the agents',
    layout: one(agentTab('cy'), { openSection: 'agents' }), after: async () => { await page.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', metaKey: true, bubbles: true }))`); await page.sleep(400); } },
  { id: 'new-agent', brief: 'New agent: the look it will get (28 px)',
    layout: one(agentTab('cy'), { openSection: 'agents' }), after: async () => { await page.eval(`[...document.querySelectorAll('button')].find(b => /New agent/.test(b.textContent))?.click()`); await page.sleep(500); } },
  { id: 'agent-settings', brief: 'Agent settings: the avatar picker, the chosen look (40 px), twelve heads and eighteen colours',
    layout: one(agentTab('cy'), { openSection: 'agents' }), after: async () => { await page.eval(`document.querySelector('[data-pane-focused] button[aria-label="Agent settings"], button[aria-label="Agent settings"]')?.click()`); await page.sleep(500); } },
];

/** Scrolls the focused pane's transcript to its start (it opens at the end). */
async function toTop() {
  await page.eval(`(() => { for (const el of document.querySelectorAll('[data-pane-focused] *')) if (el.scrollHeight > el.clientHeight + 20 && getComputedStyle(el).overflowY !== 'visible') el.scrollTop = 0; })()`);
  await page.sleep(300);
}

// Close-ups at 4x: each CSS pixel is four in the image, so a 20 px avatar is 80 px across.
const CLOSE = [
  { id: 'closeup-20', brief: 'The sidebar\'s agent rows at 20 px: Mo waiting (eyes up), Eli after a failed turn (eyes down), 4x', layout: one(agentTab('cy'), { openSection: 'agents' }), clip: '[data-agent-row]', pad: 4 },
  { id: 'closeup-20-ink', brief: 'The same rows with Appearance > Avatars: Ink, 4x', layout: one(agentTab('cy'), { openSection: 'agents' }), clip: '[data-agent-row]', pad: 4, avatars: 'ink' },
  { id: 'closeup-blink', brief: 'The blink frame: the same rows with every face\'s gaps closed for a moment, 4x', layout: one(agentTab('cy'), { openSection: 'agents' }), clip: '[data-agent-row]', pad: 4,
    after: async () => { await page.eval(`document.head.insertAdjacentHTML('beforeend', '<style>.avatar-bot .avatar-blink { opacity: 1 !important; }</style>')`); await page.sleep(200); } },
  { id: 'closeup-picker', brief: 'The avatar picker\'s twelve heads and eighteen colours, 4x', layout: one(agentTab('cy'), { openSection: 'agents' }), clip: '[role="radiogroup"][aria-label="Head"], [role="radiogroup"][aria-label="Colour"]', pad: 6,
    after: async () => { await page.eval(`document.querySelector('button[aria-label="Agent settings"]')?.click()`); await page.sleep(500); await page.eval(`document.querySelector('[role="radiogroup"][aria-label="Head"]')?.scrollIntoView({ block: 'center' })`); await page.sleep(300); } },
  { id: 'closeup-14', brief: 'The @ picker\'s rows at 14 px, 4x', layout: one(agentTab('cy'), { openSection: 'agents' }), clip: '[data-mention-picker]', pad: 2, after: async () => { await typeComposer(page, '@'); } },
  { id: 'closeup-crew', brief: 'The Home crew at 34 px, the SuperAgent at 40 px, 4x', layout: { tabs: [], panes: [{ id: 'p1', tabId: null }], focused: 'p1', ...COLUMNS, projectId: null, openSection: 'agents' },
    after: async () => { await page.eval(`document.querySelector('button[aria-label^="Close "]')?.click()`); await page.sleep(400); }, clip: 'svg.size-10, svg.size-\\[34px\\]', pad: 6 },
];

const out = [];
fs.mkdirSync(path.join(demo, 'shots'), { recursive: true });
for (const theme of ['dark', 'light']) {
  for (const s of SCREENS) {
    if (only && s.id !== only) continue;
    mock.snapshot = {};
    await load(page, { theme, layout: s.layout });
    await page.eval(`document.activeElement?.blur?.()`);
    if (s.after) await s.after();
    await page.sleep(500);
    const file = path.join(demo, 'shots', `${s.id}-${theme}.png`);
    await page.shot(file);
    out.push(`${path.basename(file)}  ${s.brief}`);
  }
}
for (const theme of ['dark', 'light']) {
  for (const s of CLOSE) {
    if (only && s.id !== only) continue;
    mock.snapshot = {};
    await load(page, { theme, layout: s.layout, scale: 4, avatars: s.avatars ?? 'colour' });
    await page.eval(`document.activeElement?.blur?.()`);
    if (s.after) await s.after();
    await page.sleep(500);
    const clip = await page.box(s.clip, s.pad);
    if (!clip) throw new Error(`${s.id}: nothing matches ${s.clip}`);
    const file = path.join(demo, 'shots', `${s.id}-${theme}.png`);
    await page.shot(file, clip);
    out.push(`${path.basename(file)}  ${s.brief}`);
  }
}
console.log(out.join('\n'));
console.log('page errors', JSON.stringify(page.errors));
await page.close();
process.exit(page.errors.length ? 1 : 0);
