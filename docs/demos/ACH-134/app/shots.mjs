// ACH-134 app shots: the board overview line on the Issues page and the right panel's Issues tab, from a
// vite build (build.mjs) with ACH-121's harness and demo team. No PodCode server runs; Chrome runs
// headless on CDP_PORT (default 9423).
//   node docs/demos/ACH-134/app/shots.mjs before /tmp/ach134-before-dist   (c595149: no line)
//   node docs/demos/ACH-134/app/shots.mjs after /tmp/ach134-after-dist     (this branch, data as today)
//   node docs/demos/ACH-134/app/shots.mjs ach133 /tmp/ach134-after-dist    (this branch, with ACH-133's fields mocked)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { feed, load, mock, openApp } from '../../ACH-121/capture/app.mjs';
import { CLOCK, snapshot } from '../../ACH-121/capture/fixture.mjs';

const [mode = 'after', distArg = '/tmp/ach134-after-dist'] = process.argv.slice(2);
if (!['before', 'after', 'ach133'].includes(mode)) throw new Error(`mode: before, after or ach133, not ${mode}`);
const out = path.dirname(fileURLToPath(import.meta.url));
const page = await openApp(path.resolve(distArg), Number(process.env.CDP_PORT ?? 9423));
// As the desktop app: its window opens the socket without a browser ticket (web/browserAuth.ts, ACH-129).
await page.send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) PodCode/0.3.3 Chrome/142.0.0.0 Electron/39.0.0 Safari/537.36', platform: 'MacIntel' });
const MIN = 60_000;
const ach133 = mode === 'ach133';

const event = (at, kind = 'comment') => ({ at, by: { kind: 'agent', id: 'lux' }, kind, text: 'Working on it.' });
const issue = (id, key, title, status, extra = {}) => ({
  id, key, title, text: title, projectId: 'p-ach', status, priority: 'normal', labels: [], relations: [], order: Number(key.slice(4)),
  createdAt: CLOCK - 6 * 60 * MIN, updatedAt: CLOCK - 4 * MIN, by: 'super', activity: [], ...extra,
});
const claim = (agentId, ago, leaseIn) => ({ agentId, claim: { agentId, claimedAt: CLOCK - ago * MIN, leaseUntil: CLOCK + leaseIn * MIN }, activity: [event(CLOCK - ago * MIN, 'claim')] });
// The demo's board: done today (one in the last hour), running (a claim, and an assignment), stalled (a
// lease near its end; no progress for 35 minutes), one that fails under ACH-133, blocked, ready, in review.
const ISSUES = [
  issue('d1', 'ACH-150', 'Atomic claim with a lease', 'done', { doneAt: CLOCK - 25 * MIN, updatedAt: CLOCK - 25 * MIN }),
  issue('d2', 'ACH-151', 'Ready issues in priority order', 'done', { doneAt: CLOCK - 3 * 60 * MIN, updatedAt: CLOCK - 3 * 60 * MIN }),
  issue('d3', 'ACH-152', 'Claims survive a restart', 'done', { doneAt: CLOCK - 5 * 60 * MIN, updatedAt: CLOCK - 5 * 60 * MIN }),
  issue('r1', 'ACH-141', 'Renew a claim while its agent works', 'in_progress', { ...claim('lux', 12, 18), activity: [event(CLOCK - 12 * MIN, 'claim'), event(CLOCK - 3 * MIN)], updatedAt: CLOCK - 3 * MIN }),
  issue('r2', 'ACH-144', 'Restart smoke test for queued mail', 'in_progress', { agentId: 'ivy', delegationId: 'd-ivy', updatedAt: CLOCK - 5 * MIN }),
  issue('s1', 'ACH-145', 'Release a claim when its agent stops', 'in_progress', { ...claim('kai', 28, 2), activity: [event(CLOCK - 28 * MIN, 'claim'), event(CLOCK - 6 * MIN)], updatedAt: CLOCK - 6 * MIN }),
  issue('s2', 'ACH-146', 'Progress posts renew the lease', 'in_progress', { ...claim('gus', 50, 25), activity: [event(CLOCK - 50 * MIN, 'claim'), event(CLOCK - 35 * MIN)], updatedAt: CLOCK - 35 * MIN }),
  // ACH-133 (00bef25): a failed issue is needs_you, with `failed` set. Today it is just todo.
  issue('f1', 'ACH-147', 'Batch create with needs', ach133 ? 'needs_you' : 'todo', { updatedAt: CLOCK - 15 * MIN, ...(ach133 ? { failed: { at: CLOCK - 15 * MIN, agentId: 'ada', reason: 'Tests fail on CI: 3 in issueClaims' } } : {}) }),
  issue('a1', 'ACH-140', 'Updates feed for leads', 'todo', { priority: 'high', relations: [{ type: 'blocks', issueId: 'b1' }] }),
  issue('b1', 'ACH-143', 'Hand idle agents the next ready issue', 'todo'),
  issue('v1', 'ACH-142', 'Claim marks on the issue rows', 'in_review', { ...claim('rhea', 40, 5) }),
];
const data = (() => {
  const s = snapshot();
  s.projects = s.projects.map(p => (p.id === 'p-ach' ? { ...p, code: 'ACH' } : p));
  // The snapshot field the row actions wait for (not in ACH-133's 00bef25 yet). Today's server sends none.
  s.super = { ...s.super, issues: ISSUES, ...(ach133 ? { issueActions: ['retry', 'release', 'cancel'] } : {}) };
  return s;
})();

const COLUMNS = { sidebar: true, sidebarView: 'agents', rail: true, workspace: false, rightPanel: true, rightView: 'issues', superPanelShown: false, hiddenPanelTabs: [] };
const layout = { tabs: [{ id: 't-issues', content: { kind: 'issues', issueId: 'r1' } }], panes: [{ id: 'p1', tabId: 't-issues' }], focused: 'p1', ...COLUMNS, projectId: null, openSection: 'agents' };

async function open(theme) {
  await load(page, { theme, layout, scale: 2 });
  await feed(page, { type: 'snapshot', data });
  await page.eval(`document.activeElement?.blur?.()`);
  await page.sleep(600);
  const lines = await page.eval(`[...document.querySelectorAll('[data-board-overview]')].map(l => l.textContent.replace(/\\s+/g, ' ').trim())`);
  const want = mode === 'before' ? 0 : 2;
  if (lines.length !== want) throw new Error(`expected ${want} overview lines, got ${JSON.stringify(lines)}`);
  return lines;
}
const shot = (file, clip) => page.shot(path.join(out, file), clip);
const listed = () => page.eval(`[...document.querySelectorAll('[data-inbox-id]')].map(e => e.dataset.inboxId).join(',')`);
const panelRows = () => page.eval(`[...document.querySelectorAll('[data-panel-row]')].map(e => e.dataset.panelRow).join(',')`);
const rowActions = id => page.eval(`[...document.querySelectorAll('[data-panel-row="${id}"] [data-panel-row-actions] button')].map(b => b.textContent.trim() || b.getAttribute('aria-label').split(' ')[0]).join(', ')`);
const panelBox = () => page.box('[data-panel-toolbar], [data-panel-row]', 6);

const log = [];
for (const theme of ['dark', 'light']) {
  // 1. The window: the Issues page and the right panel, each with its line (none before).
  const lines = await open(theme);
  await shot(`${mode}-${theme}.png`);
  log.push(`${mode}-${theme}.png  lines: ${JSON.stringify(lines)}  page lists: ${await listed()}`);
  // 2. The right panel, close: its toolbar, line and rows.
  await shot(`${mode}-panel-${theme}.png`, await panelBox());
  log.push(`${mode}-panel-${theme}.png  rows: ${await panelRows()}`);
  if (mode === 'before') continue;

  if (mode === 'after') {
    // 3. "stalled" picked on the Issues page, and on the panel: the filled chip, only its issues.
    await page.eval(`document.querySelectorAll('[data-board-overview]')[0].querySelector('[data-overview="stalled"]').click()`);
    await page.eval(`document.querySelectorAll('[data-board-overview]')[1].querySelector('[data-overview="stalled"]').click()`);
    await page.sleep(500);
    await shot(`after-picked-stalled-${theme}.png`);
    log.push(`after-picked-stalled-${theme}.png  page lists: ${await listed()}  panel rows: ${await panelRows()}`);
    // 4. The hovers: who holds each running issue; today's done ones, with the last-hour filter.
    for (const [kind, head, file] of [['running', 'Running', 'hover-running'], ['doneToday', 'Done today', 'hover-done']]) {
      await open(theme);
      await page.hover(`[data-board-overview] [data-overview="${kind}"]`);
      await page.sleep(700);
      const card = await page.eval(`(() => { const c = [...document.querySelectorAll('[id]')].find(e => (e.textContent ?? '').startsWith(${JSON.stringify(head)}) && e.getBoundingClientRect().width > 100 && e.getBoundingClientRect().width < 400); return c ? c.textContent.replace(/\\s+/g, ' ').trim() : null; })()`);
      if (!card) throw new Error(`${file}: no hover card`);
      await shot(`after-${file}-${theme}.png`);
      log.push(`after-${file}-${theme}.png  card: ${card}`);
    }
    // 4b. The last-hour filter, from the done hover: the done chip shows as picked.
    await page.eval(`document.querySelector('[data-overview="lastHour"]').click()`);
    await page.sleep(500);
    const pressed = await page.eval(`document.querySelector('[data-board-overview] [data-overview="doneToday"]').getAttribute('aria-pressed')`);
    log.push(`(last hour picked) page lists: ${await listed()}  done chip pressed: ${pressed}`);
    // 5. A stalled row hovered: no Retry or Release before ACH-133.
    await open(theme);
    await page.hover('[data-panel-row="s1"]');
    await page.sleep(400);
    await shot(`after-row-stalled-${theme}.png`, await page.box('[data-panel-row="s1"]', 8));
    log.push(`after-row-stalled-${theme}.png  s1: ${await rowActions('s1')}`);
  } else {
    // 3. The row actions, with ACH-133's fields: a stalled, a failed and a running row, hovered.
    for (const [id, what] of [['s1', 'stalled'], ['f1', 'failed'], ['r1', 'running']]) {
      await open(theme);
      await page.hover(`[data-panel-row="${id}"]`);
      await page.sleep(400);
      await shot(`ach133-actions-${what}-${theme}.png`, await page.box(`[data-panel-row="${id}"]`, 8));
      log.push(`ach133-actions-${what}-${theme}.png  ${id}: ${await rowActions(id)}`);
    }
    // 4. Release on the stalled row calls ACH-133's endpoint.
    await open(theme);
    mock.calls.length = 0;
    await page.hover('[data-panel-row="s1"]');
    await page.sleep(400);
    await page.eval(`document.querySelector('[data-panel-row="s1"] [data-panel-row-actions] button[aria-label^="Release"]').click()`);
    await page.sleep(500);
    log.push(`(Release clicked) calls: ${mock.calls.filter(c => c.startsWith('POST')).join('; ')}`);
  }
}
console.log(log.join('\n'));
console.log('page errors', JSON.stringify(page.errors));
await page.close();
process.exit(page.errors.length ? 1 : 0);
