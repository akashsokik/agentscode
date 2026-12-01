// ACH-131 build (ACH-D167): the Issues page and the right panel before and after the claim and Blocked
// marks, in the real app: vite builds of main a0f55c8 (before) and of feat/ACH-131-claims-ui (after),
// with ACH-121's harness, its demo team and the issues of the approved demo. No PodCode server runs;
// Chrome runs headless on CDP_PORT (default 9423).
//   (a copy of main a0f55c8) npx vite build --outDir /tmp/ach131-before-dist --emptyOutDir
//   (this branch)            npx vite build --outDir /tmp/ach131-after-dist --emptyOutDir
//   node docs/demos/ACH-131/app/shots.mjs /tmp/ach131-before-dist before
//   node docs/demos/ACH-131/app/shots.mjs /tmp/ach131-after-dist after
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { feed, load, openApp } from '../../ACH-121/capture/app.mjs';
import { CLOCK, snapshot } from '../../ACH-121/capture/fixture.mjs';

const demo = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
const dist = path.resolve(process.argv[2] ?? '/tmp/ach131-after-dist');
const tag = process.argv[3] ?? 'after';
const page = await openApp(dist, Number(process.env.CDP_PORT ?? 9423));
// As the desktop app (what the user sees): its window opens the socket without a browser ticket
// (web/browserAuth.ts, ACH-129), which the ACH-121 mock does not hand out.
await page.send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) PodCode/0.3.3 Chrome/142.0.0.0 Electron/39.0.0 Safari/537.36', platform: 'MacIntel' });
const MIN = 60_000;

// The five states (ACH-131). Claims as Lux's server keeps them: issue.claim = { agentId, claimedAt, leaseUntil }.
// "Blocked": another open issue has a 'blocks' relation to this one.
const issue = (id, key, title, status, extra = {}) => ({
  id, key, title, text: title, projectId: 'p-ach', status, priority: 'normal', labels: [], relations: [], order: Number(id.slice(1)),
  createdAt: CLOCK - 3 * 60 * MIN, updatedAt: CLOCK - 5 * MIN, by: 'super', ...extra,
});
const ISSUES = [
  issue('i1', 'ACH-140', 'Atomic claim with a lease', 'todo', { priority: 'high', relations: [{ type: 'blocks', issueId: 'i4' }] }),
  issue('i2', 'ACH-141', 'Renew a claim while its agent works', 'in_progress', { agentId: 'lux', claim: { agentId: 'lux', claimedAt: CLOCK - 12 * MIN, leaseUntil: CLOCK + 18 * MIN } }),
  issue('i3', 'ACH-142', 'Claim marks on the issue rows', 'in_review', { agentId: 'gus', claim: { agentId: 'gus', claimedAt: CLOCK - 40 * MIN, leaseUntil: CLOCK + 5 * MIN } }),
  issue('i4', 'ACH-143', 'Hand idle agents the next ready issue', 'todo'),
  issue('i5', 'ACH-144', 'Restart smoke test for queued mail', 'in_progress', { agentId: 'ivy', delegationId: 'd-ivy' }),
  // Claimed, then a blocker was added: the claim avatar and the blocked mark on one row, beside its status (ACH-D99).
  issue('i6', 'ACH-145', 'Release a claim when its agent stops', 'in_progress', { agentId: 'kai', claim: { agentId: 'kai', claimedAt: CLOCK - 7 * MIN, leaseUntil: CLOCK + 23 * MIN } }),
];
ISSUES[0].relations.push({ type: 'blocks', issueId: 'i6' });
const STATES = {
  'ACH-140': 'ready and unclaimed',
  'ACH-141': 'claimed by Lux, lease live',
  'ACH-142': 'claimed by Gus, then submitted for review',
  'ACH-143': 'blocked by ACH-140, which is open',
  'ACH-144': "the SuperAgent's direct assignment to Ivy (no claim)",
  'ACH-145': 'claimed by Kai, then blocked by ACH-140: both marks on one row, beside its status icon',
};
const data = (() => {
  const s = snapshot();
  s.projects = s.projects.map(p => (p.id === 'p-ach' ? { ...p, code: 'ACH' } : p));
  s.super = { ...s.super, issues: ISSUES };
  return s;
})();

const COLUMNS = { sidebar: true, sidebarView: 'agents', rail: true, workspace: false, rightPanel: true, rightView: 'issues', superPanelShown: false, hiddenPanelTabs: [] };
const layout = { tabs: [{ id: 't-issues', content: { kind: 'issues', issueId: 'i2' } }], panes: [{ id: 'p1', tabId: 't-issues' }], focused: 'p1', ...COLUMNS, projectId: null, openSection: 'agents' };

async function issues(theme, scale = 2, needMarks = true) {
  await load(page, { theme, layout, scale });
  await feed(page, { type: 'snapshot', data });
  await page.eval(`document.activeElement?.blur?.()`);
  await page.sleep(600);
  const marks = await page.eval(`[...document.querySelectorAll('[data-mark]')].map(m => m.dataset.mark).join(',')`);
  if (needMarks && (!marks.includes('claim') || !marks.includes('blocked'))) throw new Error(`marks missing: ${marks}`);
  return marks;
}

const out = [];
for (const theme of ['dark', 'light']) {
  const marks = await issues(theme, 2, tag === 'after');
  await page.shot(path.join(demo, `issues-${tag}-${theme}.png`));
  out.push(`issues-${tag}-${theme}.png  marks: ${marks || 'none'}`);
  if (tag !== 'after') continue;
  // The hovers: the Issues page's claim mark (Gus's, in review), then its Blocked mark.
  for (const [mark, file] of [['claim', 'hover-claim'], ['blocked', 'hover-blocked']]) {
    await issues(theme);
    await page.hover(`li [data-mark="${mark}"]`);
    await page.sleep(700);
    const card = await page.eval(`(() => { const c = [...document.querySelectorAll('[id]')].find(e => e.textContent && /claimed it|Blocked by/.test(e.textContent) && e.getBoundingClientRect().width > 100 && e.getBoundingClientRect().width < 400); return c ? c.textContent.replace(/\\s+/g, ' ').trim() : null; })()`);
    if (!card) throw new Error(`${file}: no hover card`);
    await page.shot(path.join(demo, `${file}-${tag}-${theme}.png`));
    out.push(`${file}-${tag}-${theme}.png  card: ${card}`);
  }
}
console.log(Object.entries(STATES).map(([k, v]) => `${k}: ${v}`).join('\n'));
console.log(out.join('\n'));
console.log('page errors', JSON.stringify(page.errors));
await page.close();
process.exit(page.errors.length ? 1 : 0);
