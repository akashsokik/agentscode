// ACH-220 demo: a reply fading in, old build against new, as frames at fixed times. Offscreen
// (ALL-D20), with the capture kit; every process closed before it exits (ALL-N33).
//   node docs/demos/ACH-220/frames.ts <distDir> <label> <outDir>
// Each run is its own process (the kit's instance needs one). Animations are paused as the reply
// lands and each frame sets their time, so frames show exactly t ms into the fade.
import fs from 'node:fs';
import path from 'node:path';
import { connect } from '../../../scripts/capture-kit/cdp.ts';
import { launchChrome } from '../../../scripts/capture-kit/chrome.ts';
import { startInstance } from '../../../scripts/capture-kit/instance.ts';

const [distDir, label, out] = process.argv.slice(2);
if (!distDir || !label || !out) { console.error('Usage: frames.ts <distDir> <label> <outDir>'); process.exit(2); }
fs.mkdirSync(out, { recursive: true });

export const FRAMES_MS = [0, 120, 300, 500, 800, 1100];
const SHORT = 'Fixed the flaky check: the watcher now waits for the lock before it reads, and the test covers the race.';
const para = 'The claim pass now reads the engine again when its reading is old, and the suggestions keep the recipient role and project, so a handoff names teammates who could take the same work.';
const LONG = `## What changed\n\n${para} ${para}\n\n- First, the \`rereadAtLimit\` pass.\n- Second, the paired refresh.\n- Third, the suggestions.\n\n${para}`;

const instance = await startInstance({ agents: [{ name: 'Ada', state: 'working', prompt: 'Summarise the change.', activity: 'Thinking' }] }, { distDir });
const chrome = await launchChrome();
const browser = await connect(chrome.wsUrl);
const page = await browser.newPage();
try {
  await page.viewport(1440, 900, 2);
  await page.colorScheme('dark');
  await page.goto(instance.loginUrl('/'));
  for (let i = 0; i < 100 && !(await page.eval<boolean>(`location.pathname === '/' && Boolean(document.querySelector('.agent-transcript'))`).catch(() => false)); i++) await new Promise(r => setTimeout(r, 100));
  await new Promise(r => setTimeout(r, 1200));
  const hooks = instance.hooks('Ada')!;
  for (const [kind, text] of [['short', SHORT], ['long', LONG]] as const) {
    // Hold the page's long timers (the fade's end) while frames are taken, and catch the reply as it lands.
    await page.eval(`(() => { window.__realTimeout ??= window.setTimeout; window.setTimeout = (fn, ms, ...a) => (ms >= 300 ? 0 : window.__realTimeout(fn, ms, ...a)); })()`);
    const before = await page.eval<number>(`document.querySelectorAll('.word-fading').length`);
    hooks.entry({ id: `reply-${kind}`, kind: 'agent', text });
    for (let i = 0; i < 100 && (await page.eval<number>(`document.querySelectorAll('.word-fading').length`)) <= before; i++) await new Promise(r => setTimeout(r, 10));
    await page.eval(`document.getAnimations().forEach(a => a.pause())`);
    // The newest fading block is this reply.
    const animated = await page.eval<number>(`(() => { const all = document.querySelectorAll('.word-fading'); const el = all[all.length - 1]; el.setAttribute('data-demo', '${kind}'); return el.querySelectorAll('[data-word-fade]').length; })()`);
    for (const t of FRAMES_MS) {
      await page.eval(`(() => { for (const a of document.getAnimations()) if (a.animationName === 'word-fade-in') a.currentTime = ${t}; })()`);
      await new Promise(r => setTimeout(r, 60));
      const box = await page.box(`[data-demo="${kind}"]`, 12);
      if (box) await page.screenshot(path.join(out, `${label}-${kind}-${String(t).padStart(4, '0')}.png`), { ...box, height: Math.min(box.height, 520) });
    }
    console.log(`${label} ${kind}: ${animated} animated elements`);
    // Let the fade finish and its class come off before the next reply.
    await page.eval(`(() => { window.setTimeout = window.__realTimeout; document.getAnimations().forEach(a => (a.animationName === 'word-fade-in' ? a.finish() : a.play())); document.querySelectorAll('.word-fading').forEach(e => e.classList.remove('word-fading')); })()`);
    await new Promise(r => setTimeout(r, 300));
  }
} finally {
  await page.close().catch(() => {});
  browser.close();
  await chrome.close();
  await instance.close();
}
process.exit(0);
