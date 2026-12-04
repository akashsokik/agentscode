import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

// ACH-220: looping animations pause while their element is off screen (web/offscreenPause.ts), paused
// in place so the look does not change; the shimmer and the avatars use it.

const read = (p: string) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('one shared IntersectionObserver marks data-offscreen, and styles.css pauses animations there', () => {
  const src = read('web/offscreenPause.ts');
  assert.match(src, /new IntersectionObserver\(/);
  assert.equal(src.match(/new IntersectionObserver/g)?.length, 1, 'one observer for every element');
  assert.match(src, /entry\.isIntersecting\) entry\.target\.removeAttribute\('data-offscreen'\)/);
  assert.match(src, /el\.removeAttribute\('data-offscreen'\)/, 'unmounting leaves no mark behind');
  assert.match(read('web/styles.css'), /\[data-offscreen\],\n\[data-offscreen\] \* \{\n  animation-play-state: paused !important;\n\}/);
  assert.doesNotMatch(read('web/styles.css'), /\[data-offscreen\][^{]*\{[^}]*(animation: none|display: none|opacity)/, 'paused, never removed or hidden');
});

test('the shimmer and the live avatars use it', () => {
  assert.match(read('web/mono/Shimmer.tsx'), /useOffscreenPause\(root\);[\s\S]*ref=\{root\}/);
  assert.match(read('web/ui/Avatar.tsx'), /useOffscreenPause\(svg, animate\);[\s\S]*ref=\{svg\}/);
});
