// ACH-118: a working agent's transcript line on a build of the branch, with prefers-reduced-motion
// emulated (reduce) and not (no-preference): the shimmer's state and live animations, and a screenshot.
import path from 'node:path';
const cap = path.resolve('docs/demos/ACH-116/capture');
const { openApp, load } = await import(path.join(cap, 'app.mjs'));
const page = await openApp(path.resolve(process.argv[2] ?? '/tmp/ach118-dist'), Number(process.env.CDP_PORT ?? 9418));
// A socket that never opens: the app stays on its "Connecting…" line, a Shimmer (web/App.tsx).
await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `globalThis.WebSocket = class extends EventTarget { constructor(url) { super(); this.url = url; this.readyState = 0; } send() {} close() {} }; globalThis.WebSocket.CONNECTING = 0; globalThis.WebSocket.OPEN = 1; globalThis.WebSocket.CLOSING = 2; globalThis.WebSocket.CLOSED = 3;` });
const COLUMNS = { sidebar: true, sidebarView: 'agents', rail: true, workspace: false, rightPanel: false, rightView: 'overview', superPanelShown: false, hiddenPanelTabs: [] };
const layout = { tabs: [{ id: 't-cy', content: { kind: 'agent', agentId: 'cy' } }], panes: [{ id: 'p1', tabId: 't-cy' }], focused: 'p1', ...COLUMNS, projectId: null, openSection: 'agents' };
for (const motion of ['reduce', 'no-preference']) {
  await load(page, { theme: 'dark', layout });
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }, { name: 'prefers-reduced-motion', value: motion }] });
  await page.sleep(1200);
  const state = await page.eval(`(() => {
    const t = [...document.querySelectorAll('.shimmer-text')];
    const sweep = t[0]?.querySelector('.shimmer-sweep');
    const running = document.getAnimations().filter(a => /shimmer-/.test(a.animationName || '') && a.playState === 'running').length;
    return { shimmers: t.length, text: t.map(x => x.firstChild?.textContent).slice(0, 3), textColor: t[0] && getComputedStyle(t[0]).color, sweepDisplay: sweep && getComputedStyle(sweep).display, runningShimmerAnimations: running, matches: matchMedia('(prefers-reduced-motion: reduce)').matches };
  })()`);
  console.log(motion, JSON.stringify(state));
  const box = await page.box('.shimmer-text', 0);
  if (box) {
    const clip = { x: Math.max(0, box.x - 40), y: Math.max(0, box.y - 24), width: Math.ceil(box.width) + 80, height: Math.ceil(box.height) + 48 };
    await page.shot(path.resolve(`docs/demos/ACH-118/${motion === 'reduce' ? 'reduced-motion' : 'normal-motion'}-dark.png`), clip);
  }
}
console.log('page errors', JSON.stringify(page.errors));
await page.close();
process.exit(0);
