// ACH-187: captures every activity mark on screen as the screen shows it (its [data-activity] box): with Reduce Motion (the still glyph,
// one image each), then animated (sampled until each mark's full loop of distinct frames is seen).
// Writes JSON { marks: [{ where, rect, still, frames: [sha1...] }] } to the given file.
import crypto from 'node:crypto';
import fs from 'node:fs';
const sha = b64 => crypto.createHash('sha1').update(Buffer.from(b64, 'base64')).digest('hex').slice(0, 16);
export async function capture(page, out) {
  const light = process.env.THEME === 'light';
  const rects = await page.eval(`[...document.querySelectorAll('canvas')].map(c => { const el = c.closest('[data-activity]') ?? c; const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: r.height, where: el.closest('[data-agent-row]') ? 'sidebar-row' : el.closest('[data-transcript-turn]') ? 'transcript' : (el.parentElement?.className || '').split(' ').slice(0, 3).join('.') }; })`);
  const clipShot = async r => sha((await page.send('Page.captureScreenshot', { format: 'png', clip: { x: r.x, y: r.y, width: r.width, height: r.height, scale: 1 } })).data);
  const media = reduce => page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: light ? 'light' : 'dark' }, { name: 'prefers-reduced-motion', value: reduce ? 'reduce' : 'no-preference' }] });
  await media(true);
  await page.sleep(500);
  const marks = [];
  for (const r of rects) marks.push({ where: r.where, rect: [r.x, r.y, r.width, r.height].map(n => Math.round(n * 10) / 10).join(','), still: await clipShot(r), stillAgain: await clipShot(r) });
  await media(false);
  await page.sleep(500);
  const want = Number(process.env.FRAMES_WANT ?? 40), budget = Number(process.env.FRAMES_MS ?? 20000);
  const which = (process.env.FRAMES_MARKS ?? '').split(',').filter(Boolean).map(Number);
  for (const [i, r] of rects.entries()) {
    if (which.length && !which.includes(i)) continue;
    const seen = new Set(); const start = Date.now(); let n = 0;
    while (seen.size < want && Date.now() - start < budget) { seen.add(await clipShot(r)); n++; }
    marks[i].frames = [...seen].sort(); marks[i].samples = n;
  }
  fs.writeFileSync(out, JSON.stringify({ errors: page.errors.map(e => String(e).split('\n')[0]), marks }, null, 1));
  console.log('frames written', out, marks.length, 'marks');
}
