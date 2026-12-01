// ACH-134 app shots: the board overview line on the Issues page and the right panel's Issues tab, from a
// vite build (build.mjs) with ACH-121's harness and demo team. No PodCode server runs; Chrome runs
// headless on CDP_PORT (default 9423).
//   node docs/demos/ACH-134/app/shots.mjs before /tmp/ach134-before-dist   (c595149: no line)
//   node docs/demos/ACH-134/app/shots.mjs after /tmp/ach134-after-dist     (this branch, data as today)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { feed, load, mock, openApp } from '../../ACH-121/capture/app.mjs';
import { CLOCK, snapshot } from '../../ACH-121/capture/fixture.mjs';

const [mode = 'after', distArg = '/tmp/ach134-after-dist'] = process.argv.slice(2);
if (!['before', 'after', 'narrow'].includes(mode)) throw new Error(`mode: before, after or narrow (the 280 px shots only), not ${mode}`);
const out = path.dirname(fileURLToPath(import.meta.url));
const page = await openApp(path.resolve(distArg), Number(process.env.CDP_PORT ?? 9423));
// As the desktop app: its window opens the socket without a browser ticket (web/browserAuth.ts, ACH-129).
// In front, with focus emulated: a background tab in headless Chrome throttles timers and drops focus events.
await page.send('Page.bringToFront');
await page.send('Emulation.setFocusEmulationEnabled', { enabled: true });
await page.send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) PodCode/0.3.3 Chrome/142.0.0.0 Electron/39.0.0 Safari/537.36', platform: 'MacIntel' });
const MIN = 60_000;

const event = (at, kind = 'comment') => ({ at, by: { kind: 'agent', id: 'lux' }, kind, text: 'Working on it.' });
const issue = (id, key, title, status, extra = {}) => ({
  id, key, title, text: title, projectId: 'p-ach', status, priority: 'normal', labels: [], relations: [], order: Number(key.slice(4)),
  createdAt: CLOCK - 6 * 60 * MIN, updatedAt: CLOCK - 4 * MIN, by: 'super', activity: [], ...extra,
});
const claim = (agentId, ago, leaseIn) => ({ agentId, claim: { agentId, claimedAt: CLOCK - ago * MIN, leaseUntil: CLOCK + leaseIn * MIN }, activity: [event(CLOCK - ago * MIN, 'claim')] });
// The demo's board: done today (one in the last hour), running (a claim, an assignment, and Gus's claim:
// no progress for 35 minutes, but Gus has a turn running, so not stalled), stalled (Kai's lease near its
// end; Ada idle with no progress for 30 minutes), one that fails under ACH-133, blocked, ready, in review.
const ISSUES = [
  issue('d1', 'ACH-150', 'Atomic claim with a lease', 'done', { doneAt: CLOCK - 25 * MIN, updatedAt: CLOCK - 25 * MIN }),
  issue('d2', 'ACH-151', 'Ready issues in priority order', 'done', { doneAt: CLOCK - 3 * 60 * MIN, updatedAt: CLOCK - 3 * 60 * MIN }),
  issue('d3', 'ACH-152', 'Claims survive a restart', 'done', { doneAt: CLOCK - 5 * 60 * MIN, updatedAt: CLOCK - 5 * 60 * MIN }),
  issue('r1', 'ACH-141', 'Renew a claim while its agent works', 'in_progress', { ...claim('lux', 12, 18), activity: [event(CLOCK - 12 * MIN, 'claim'), event(CLOCK - 3 * MIN)], updatedAt: CLOCK - 3 * MIN }),
  issue('r2', 'ACH-144', 'Restart smoke test for queued mail', 'in_progress', { agentId: 'ivy', delegationId: 'd-ivy', updatedAt: CLOCK - 5 * MIN }),
  issue('s1', 'ACH-145', 'Release a claim when its agent stops', 'in_progress', { ...claim('kai', 28, 2), activity: [event(CLOCK - 28 * MIN, 'claim'), event(CLOCK - 6 * MIN)], updatedAt: CLOCK - 6 * MIN }),
  issue('s2', 'ACH-146', 'Progress posts renew the lease', 'in_progress', { ...claim('gus', 50, 25), activity: [event(CLOCK - 50 * MIN, 'claim'), event(CLOCK - 35 * MIN)], updatedAt: CLOCK - 35 * MIN }),
  issue('s3', 'ACH-148', 'Stalled marks wait for an idle owner', 'in_progress', { ...claim('ada', 45, 15), activity: [event(CLOCK - 45 * MIN, 'claim'), event(CLOCK - 30 * MIN)], updatedAt: CLOCK - 30 * MIN }),
  // ACH-133 (00bef25): a failed issue is needs_you, with `failed` set. Today it is just todo.
  // Failed, as ACH-133 makes it: needs_you, with `failed` set (who, when, why).
  issue('f1', 'ACH-147', 'Batch create with needs', 'needs_you', { updatedAt: CLOCK - 15 * MIN, failed: { at: CLOCK - 15 * MIN, agentId: 'ada', reason: 'Tests fail on CI: 3 in issueClaims' } }),
  issue('a1', 'ACH-140', 'Updates feed for leads', 'todo', { priority: 'high', relations: [{ type: 'blocks', issueId: 'b1' }] }),
  issue('b1', 'ACH-143', 'Hand idle agents the next ready issue', 'todo'),
  issue('v1', 'ACH-142', 'Claim marks on the issue rows', 'in_review', { ...claim('rhea', 40, 5) }),
];
const data = (() => {
  const s = snapshot();
  s.projects = s.projects.map(p => (p.id === 'p-ach' ? { ...p, code: 'ACH' } : p));
  // The routes the server serves for the row actions (ACH-133's d915782 sends this list).
  s.super = { ...s.super, issues: ISSUES, issueActions: ['retry', 'release', 'cancel'] };
  return s;
})();

const COLUMNS = { sidebar: true, sidebarView: 'agents', rail: true, workspace: false, rightPanel: true, rightView: 'issues', superPanelShown: false, hiddenPanelTabs: [] };
const layout = { tabs: [{ id: 't-issues', content: { kind: 'issues', issueId: 'r1' } }], panes: [{ id: 'p1', tabId: 't-issues' }], focused: 'p1', ...COLUMNS, projectId: null, openSection: 'agents' };

async function open(theme, { panel, board = data } = {}) {
  await load(page, { theme, layout: panel ? { ...layout, widths: { panel } } : layout, scale: 2 });
  await feed(page, { type: 'snapshot', data: board });
  await page.eval(`document.activeElement?.blur?.()`);
  // Wait for the lines (a cold browser takes longer than a warm one), then let the page settle.
  const want = mode === 'before' ? 0 : 2;
  for (let i = 0; i < 30 && want && (await page.eval(`document.querySelectorAll('[data-board-overview]').length`)) < want; i++) await page.sleep(100);
  await page.sleep(600);
  const lines = await page.eval(`[...document.querySelectorAll('[data-board-overview]')].map(l => l.textContent.replace(/\\s+/g, ' ').trim())`);
  if (lines.length !== want) throw new Error(`expected ${want} overview lines, got ${JSON.stringify(lines)}`);
  return lines;
}
const shot = (file, clip) => page.shot(path.join(out, file), clip);
/** A clipped shot of what is in view, as is: capturing beyond the viewport resizes the page, which closes an open card. */
async function shotInView(file, clip) {
  const { data: png } = await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false, clip: { ...clip, scale: 1 } });
  fs.writeFileSync(path.join(out, file), Buffer.from(png, 'base64'));
}
const listed = () => page.eval(`[...document.querySelectorAll('[data-inbox-id]')].map(e => e.dataset.inboxId).join(',')`);
const panelRows = () => page.eval(`[...document.querySelectorAll('[data-panel-row]')].map(e => e.dataset.panelRow).join(',')`);
const rowActions = id => page.eval(`[...document.querySelectorAll('[data-panel-row="${id}"] [data-panel-row-actions] button')].map(b => b.textContent.trim() || b.getAttribute('aria-label').split(' ')[0]).join(', ')`);
const panelBox = () => page.box('[data-panel-toolbar], [data-panel-row]', 6);
/** A real key press, as the keyboard sends it (Tab moves focus; Enter presses the focused button). */
async function press(key) {
  const code = { Tab: 9, Enter: 13, Escape: 27 }[key];
  await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code: key, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code });
  if (key === 'Enter') await page.send('Input.dispatchKeyEvent', { type: 'char', key, code: key, text: '\r', unmodifiedText: '\r' });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code });
}

const active = () => page.eval(`(() => { const e = document.activeElement; return (e.dataset.overview ?? (e.dataset.overviewHover ? 'card:' + e.dataset.overviewHover : e.tagName + (e.dataset.inboxId ? ':' + e.dataset.inboxId : ''))) + ' "' + (e.textContent ?? '').replace(/\\s+/g, ' ').trim().slice(0, 40) + '"'; })()`);
const cards = () => page.eval(`document.querySelectorAll('[role=dialog]').length`);
/** The narrow right panel, with all five counts (step 4d). */
async function narrow(theme) {
  // 4d. The narrow right panel, with all five counts: every count in full, at rest and with the done card
  // open from keyboard focus. Per line: its fit, scrollWidth <= clientWidth, its rows, and per count that
  // its text is not clipped (scrollWidth <= clientWidth) and reads in full. 260 px is the panel's narrowest.
  const measure = () => page.eval(`JSON.stringify([...document.querySelectorAll('[data-board-overview]')].map(l => {
    const counts = [...l.querySelectorAll('button')];
    return { fit: Number(l.dataset.fit), scroll: l.scrollWidth, client: l.clientWidth, fits: l.scrollWidth <= l.clientWidth,
      rows: new Set(counts.map(b => Math.round(b.getBoundingClientRect().top))).size,
      clipped: counts.filter(b => b.scrollWidth > b.clientWidth || getComputedStyle(b).textOverflow === 'ellipsis').map(b => b.textContent.trim()),
      text: counts.map(b => b.textContent.replace(/\\s+/g, ' ').trim()).join(' / ') };
  }))`);
  for (const panel of [280, 260]) {
    await open(theme, { panel });
    const rest = await measure();
    if (panel === 280) await shot(`after-narrow-280-${theme}.png`, await panelBox());
    // Keyboard focus on the panel's "done": Tab from the last stop before the line, its toolbar's Add.
    await page.eval(`document.querySelector('[data-panel-toolbar] button[aria-label="Add an issue"]').focus()`);
    await press('Tab');
    await page.sleep(400);
    const focusedOn = await active();
    const open2 = await cards();
    if (panel === 280) await shotInView(`after-narrow-280-card-${theme}.png`, await page.box('[data-panel-toolbar], [data-panel-row], [role=dialog]', 6));
    log.push(`(${panel} px panel) at rest: ${rest}`);
    log.push(`(${panel} px panel) Tab from its toolbar: ${focusedOn}, cards open ${open2}: ${await measure()}`);
  }
}

const log = [];
try {
for (const theme of ['dark', 'light']) {
  if (mode === 'narrow') { await narrow(theme); continue; }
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
    // 4. The hovers: who holds each running issue; today's done ones, with the last-hour filter. A count's
    // card opens on hover or on focus; focus opens it at once, so the shot never races the hover delay.
    for (const [kind, head, file] of [['running', 'Running', 'hover-running'], ['doneToday', 'Done today', 'hover-done']]) {
      await open(theme);
      await page.eval(`document.querySelector('[data-board-overview] [data-overview="${kind}"]').focus()`);
      let card = null;
      for (let i = 0; i < 20 && !card; i++) {
        await page.sleep(100);
        card = await page.eval(`(() => { const c = [...document.querySelectorAll('[role=tooltip], [role=dialog]')].find(e => (e.textContent ?? '').startsWith(${JSON.stringify(head)})); return c ? c.textContent.replace(/\\s+/g, ' ').trim() : null; })()`);
      }
      if (!card) throw new Error(`${file}: no card`);
      await page.sleep(300);
      await shot(`after-${file}-${theme}.png`);
      log.push(`after-${file}-${theme}.png  card: ${card}`);
    }
    // 4b. The last-hour filter, from the done hover: the done chip shows as picked.
    await page.eval(`document.querySelector('[data-overview-hover="lastHour"]').click()`);
    await page.sleep(500);
    const pressed = await page.eval(`document.querySelector('[data-board-overview] [data-overview="doneToday"]').getAttribute('aria-pressed')`);
    log.push(`(last hour picked from the hover) page lists: ${await listed()}  done chip pressed: ${pressed}`);
    // 4c. The same by keyboard, with real keys. Tab from the search box reaches "done", which opens its
    // card (the line keeps its width); Tab moves onto the card's "1 in the last hour"; Enter picks it.
    // From there Escape closes the card on "done", Shift+Tab goes back to "done", Tab carries on.
    const toDone = async (board) => {
      await open(theme, { board });
      await page.eval(`document.querySelector('input[placeholder="Filter issues"]').focus()`);
      await press('Tab');
      await page.sleep(400);
    };
    await toDone();
    const onDone = await active();
    const placed = await page.eval(`(() => { const c = document.querySelector('[role=dialog]'); const d = document.querySelector('[data-board-overview] [data-overview="doneToday"]').getBoundingClientRect(); const r = c.getBoundingClientRect(); return 'card ' + Math.round(r.left) + ',' + Math.round(r.top) + ' under done at ' + Math.round(d.left) + ',' + Math.round(d.bottom); })()`);
    await shot(`after-keyboard-done-${theme}.png`);
    log.push(`after-keyboard-done-${theme}.png  Tab from search: focus on ${onDone}, cards open ${await cards()}; ${placed}`);
    await press('Tab');
    await page.sleep(300);
    const inCard = await active();
    await shot(`after-keyboard-last-hour-${theme}.png`);
    await press('Enter');
    await page.sleep(500);
    log.push(`after-keyboard-last-hour-${theme}.png  Tab: focus on ${inCard}; Enter lists ${await listed()}, focus on ${await active()}, pressed ${await page.eval(`document.querySelector('[data-board-overview] [data-overview="doneToday"]').getAttribute('aria-pressed')`)}`);
    await toDone();
    await press('Tab');
    await page.sleep(200);
    await press('Escape');
    await page.sleep(400);
    log.push(`  (done, Tab, Escape) focus on ${await active()}, cards open ${await cards()}`);
    await toDone();
    await press('Tab');
    await page.sleep(200);
    await press('Tab');
    await page.sleep(400);
    log.push(`  (done, Tab, Tab) focus on ${await active()}, cards open ${await cards()}`);
    // No trap: with "done" the only count, Tab from the card leaves the line for what follows it.
    const doneOnly = { ...data, super: { ...data.super, issues: ISSUES.filter(g => g.status === 'done') } };
    await toDone(doneOnly);
    await press('Tab');
    await page.sleep(200);
    const only = await active();
    await press('Tab');
    await page.sleep(400);
    const after = await active();
    await press('Tab');
    await page.sleep(300);
    log.push(`  (only "done": done, Tab, Tab, Tab) ${only} -> ${after} -> ${await active()}`);
    await narrow(theme);
    // 5. The row actions: one way back per row. Retry on the failed row, Release on a stalled one,
    // Cancel on a running one, and Cancel on Gus's (his turn is running, so it is not stalled).
    for (const [id, what] of [['s1', 'stalled'], ['f1', 'failed'], ['r1', 'running'], ['s2', 'owner-working']]) {
      await open(theme);
      await page.hover(`[data-panel-row="${id}"]`);
      await page.sleep(400);
      await shot(`after-actions-${what}-${theme}.png`, await page.box(`[data-panel-row="${id}"]`, 8));
      log.push(`after-actions-${what}-${theme}.png  ${id}: ${await rowActions(id)}`);
    }
    // 6. Each action, clicked, sends its own route and nothing else (no status change).
    for (const [id, action] of [['f1', 'Retry'], ['s1', 'Release'], ['r1', 'Cancel']]) {
      await open(theme);
      mock.calls.length = 0;
      await page.hover(`[data-panel-row="${id}"]`);
      await page.sleep(400);
      await page.eval(`document.querySelector('[data-panel-row="${id}"] [data-panel-row-actions] button[aria-label^="${action}"]').click()`);
      await page.sleep(500);
      log.push(`(${action} on ${id} clicked) sent: ${mock.calls.filter(c => !c.startsWith('GET')).join('; ')}`);
    }
  }
}
} finally {
  console.log(log.join('\n'));
  console.log('page errors', JSON.stringify(page.errors));
  // Always close the tab: one left open by a failed run slows the next.
  await page.close();
}
process.exit(page.errors.length ? 1 : 0);
