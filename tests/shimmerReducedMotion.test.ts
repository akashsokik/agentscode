import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

// ACH-118: the Shimmer honours prefers-reduced-motion, as the working spinner (StatusMark's
// motion-reduce:animate-none, tests/workingSpinner.test.ts) and the avatars already do. Under reduced
// motion the band is hidden and nothing animates; the label rests at its 40%. Normal motion keeps
// ACH-69's compositor sweep (ACH-D153) as it is.

const css = fs.readFileSync(new URL('../web/styles.css', import.meta.url), 'utf8');
const shimmer = fs.readFileSync(new URL('../web/mono/Shimmer.tsx', import.meta.url), 'utf8');

/** The bodies of every `@media (prefers-reduced-motion: reduce)` block, braces balanced. */
function reducedMotionBlocks(source: string): string[] {
  const blocks: string[] = [];
  const head = /@media \(prefers-reduced-motion: reduce\)\s*\{/g;
  for (let m = head.exec(source); m; m = head.exec(source)) {
    let depth = 1;
    let i = m.index + m[0].length;
    const start = i;
    while (i < source.length && depth > 0) {
      if (source[i] === '{') depth++;
      else if (source[i] === '}') depth--;
      i++;
    }
    blocks.push(source.slice(start, i - 1));
  }
  return blocks;
}

/** The declarations of `selector { ... }` in a stretch of CSS, or null. */
function rule(source: string, selector: string): string | null {
  const m = new RegExp(`(^|[\\s}])${selector.replace('.', '\\.')}\\s*\\{([^}]*)\\}`).exec(source);
  return m ? m[2] : null;
}

test('ACH-118: under reduced motion the shimmer band is hidden and neither of its animations runs', () => {
  const block = reducedMotionBlocks(css).find(b => b.includes('.shimmer-sweep'));
  assert.ok(block, 'a prefers-reduced-motion block covers the shimmer');
  const sweep = rule(block, '.shimmer-sweep');
  assert.ok(sweep);
  assert.match(sweep, /display:\s*none/, 'the band is not drawn');
  assert.match(sweep, /animation:\s*none/, 'the window does not move');
  assert.match(rule(block, '.shimmer-copy') ?? '', /animation:\s*none/, 'the letters do not move');
  // What shows instead is the label itself, at the shimmer's 40%, readable as at rest.
  assert.doesNotMatch(block, /\.shimmer-text\s*\{[^}]*(?:display:\s*none|visibility:\s*hidden|opacity:\s*0)/, 'the text stays');
  assert.match(rule(css, '.shimmer-text') ?? '', /color: hsl\(\s*var\(--theme-hue\) var\(--theme-saturation\) var\(--content-lightness\) \/ 0\.4\s*\)/);
});

test('ACH-118: with normal motion the sweep is as ACH-69 built it (ACH-D153)', () => {
  assert.match(rule(css, '.shimmer-sweep') ?? '', /animation: shimmer-window calc\(var\(--shimmer-duration, 2s\) \* 10\) var\(--shimmer-sweeps\) infinite;/);
  assert.match(rule(css, '.shimmer-copy') ?? '', /animation: shimmer-letters calc\(var\(--shimmer-duration, 2s\) \* 10\) var\(--shimmer-sweeps\) infinite;/);
  // The component still renders the band; only the stylesheet decides it is hidden.
  assert.match(shimmer, /<span aria-hidden className="shimmer-sweep">/);
  assert.match(shimmer, /<span className="shimmer-copy">\{children\}<\/span>/);
});
