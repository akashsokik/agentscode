import assert from 'node:assert/strict';
import test from 'node:test';
import type { Element, Root } from 'hast';
import { rehypeWordFade, WORD_FADE_MAX_WORDS } from '../web/ui/rehypeWordFade.ts';
// Loaded by URL, so the server typecheck (no DOM library) does not take wordFade.ts in.
type FadeTarget = { dataset: { wordFade?: string }; style: { animationDelay: string } };
const { staggerWordFades } = await import(new URL('../web/ui/wordFade.ts', import.meta.url).href) as { staggerWordFades(root: { querySelectorAll(selector: string): ArrayLike<FadeTarget> & Iterable<FadeTarget> }): number };

const el = (tagName: string, children: Element['children'], properties: Element['properties'] = {}): Element => ({ type: 'element', tagName, properties, children });
const text = (value: string) => ({ type: 'text' as const, value });

test('every word gets its own fading span and spaces stay text', () => {
  const tree: Root = { type: 'root', children: [el('p', [text('Fixed the  fold.'), el('strong', [text('Done now')])])] };
  rehypeWordFade()(tree);
  const p = tree.children[0] as Element;
  const words = p.children.filter((c): c is Element => c.type === 'element' && 'dataWordFade' in c.properties);
  assert.deepEqual(words.map(w => (w.children[0] as { value: string }).value), ['Fixed', 'the', 'fold.']);
  assert.deepEqual(p.children.filter(c => c.type === 'text').map(c => (c as { value: string }).value), [' ', '  '], 'whitespace is left as text');
  const strong = p.children.at(-1) as Element;
  assert.equal(strong.tagName, 'strong');
  assert.equal(strong.children.length, 3, 'words inside inline formatting are wrapped too');
});

test('code, links and blocks of code fade as one unit, their text untouched', () => {
  const code = el('pre', [el('code', [text('npm test')])]);
  const link = el('a', [text('the docs')], { href: 'https://example.com' });
  const tree: Root = { type: 'root', children: [code, el('p', [link])] };
  rehypeWordFade()(tree);
  assert.ok('dataWordFade' in code.properties);
  assert.deepEqual((code.children[0] as Element).children, [text('npm test')], 'no spans inside code');
  assert.ok('dataWordFade' in link.properties);
  assert.equal(link.properties.href, 'https://example.com', 'the link keeps its own properties');
  assert.deepEqual(link.children, [text('the docs')]);
});

// ---- ACH-220: long replies fade by block -------------------------------------------------------

const words = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `w${from + i}`).join(' ');
const faded = (node: Root | Element): Element[] => node.children.flatMap(c => (c.type !== 'element' ? [] : 'dataWordFade' in c.properties ? [c, ...faded(c)] : faded(c)));

test('a reply up to WORD_FADE_MAX_WORDS keeps the word-by-word fade', () => {
  const tree: Root = { type: 'root', children: [el('p', [text(words(WORD_FADE_MAX_WORDS))])] };
  rehypeWordFade()(tree);
  assert.equal(faded(tree).length, WORD_FADE_MAX_WORDS);
  assert.ok(faded(tree).every(w => w.tagName === 'span' && w.properties.dataWordFade === ''));
});

test('a longer reply fades by block, each marked with where its first word sits, and no word spans', () => {
  const nested = el('li', [el('p', [text(words(5, 40))]), el('ul', [el('li', [text(words(5, 45))])])]);
  const tree: Root = { type: 'root', children: [
    el('h2', [text(words(2))]),
    text('\n'),
    el('p', [text(words(30, 2)), el('strong', [text(words(3, 32))]), el('a', [text('the docs')], { href: 'https://x' })]),
    el('ul', [el('li', [text(words(4, 36))]), nested]),
    el('pre', [el('code', [text('const a = 1;\nconst b = 2;')])]),
    el('p', [text(words(20, 50))]),
  ] };
  rehypeWordFade()(tree);
  const blocks = faded(tree);
  // h2, p, the tight li, the nested li's p and inner li, pre, p.
  assert.deepEqual(blocks.map(b => b.tagName), ['h2', 'p', 'li', 'p', 'li', 'pre', 'p']);
  const total = 2 + 30 + 3 + 1 + 4 + 5 + 5 + 1 + 20;
  assert.deepEqual(blocks.map(b => b.properties.dataWordFade), [`0/${total}`, `2/${total}`, `36/${total}`, `40/${total}`, `45/${total}`, `50/${total}`, `51/${total}`]);
  assert.equal(nested.properties.dataWordFade, undefined, 'a list item holding blocks is opened up');
  const p = tree.children[2] as Element;
  assert.equal((p.children[0] as { value: string }).value, words(30, 2), 'its text is left whole');
});

test('staggerWordFades: blocks start when their first word would have, on the same curve and span', () => {
  const fake = (values: string[]) => {
    const els = values.map(v => ({ dataset: { wordFade: v }, style: { animationDelay: '' } }));
    return { els, root: { querySelectorAll: () => els } };
  };
  // Word mode: 101 words.
  const word = fake(Array.from({ length: 101 }, () => ''));
  const spanWords = staggerWordFades(word.root);
  // Block mode over the same 101 words: blocks at words 0, 50 and 100.
  const block = fake(['0/101', '50/101', '100/101']);
  const spanBlocks = staggerWordFades(block.root);
  assert.equal(spanBlocks, spanWords, 'the same reveal length');
  assert.deepEqual(block.els.map(e => e.style.animationDelay), [word.els[0], word.els[50], word.els[100]].map(e => e.style.animationDelay));
});
