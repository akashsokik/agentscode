import type { Element, ElementContent, Root } from 'hast';

/* The word-wrapping half of wordFade.ts, with no DOM in it, so it is tested directly. */

/** Text here is not prose (code, drawings) or reads whole (links): it fades as one unit. */
const UNIT_TAGS = new Set(['a', 'code', 'pre', 'svg', 'math', 'kbd', 'img', 'input']);

/**
 * ACH-220: past this many words a reply fades block by block (paragraphs, list items, headings, code),
 * not word by word. Each animated word is styled every frame while it fades, and a long reply's
 * hundreds of spans were the renderer's biggest cost while a team worked. Short replies keep the
 * word-by-word look.
 */
export const WORD_FADE_MAX_WORDS = 60;

/** Blocks that fade whole in a long reply. */
const LEAF_BLOCKS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'table', 'hr', 'img']);
/** A list item holding one of these is opened up, so its nested parts fade in turn. */
const NESTED_BLOCKS = new Set(['p', 'ul', 'ol', 'pre', 'blockquote', 'table']);

/** The words a tree reads as, counted as the word-by-word fade would wrap them. */
function countWords(node: Root | ElementContent): number {
  if (node.type === 'text') return node.value.split(/\s+/).filter(Boolean).length;
  if (node.type !== 'element' && node.type !== 'root') return 0;
  if (node.type === 'element' && (UNIT_TAGS.has(node.tagName) || node.properties?.dataRef !== undefined)) return 1;
  return node.children.reduce((n, c) => n + countWords(c as ElementContent), 0);
}

/**
 * A long reply: each block fades whole, marked with where its first word sits in the reply
 * ("start/total"), so it starts when that word would have and the reveal keeps its pace.
 */
function markBlocks(tree: Root, total: number): void {
  let seen = 0;
  const walk = (parent: Root | Element) => {
    for (const child of parent.children) {
      if (child.type === 'text') { seen += countWords(child); continue; }
      if (child.type !== 'element') continue;
      const opens = child.tagName === 'li' ? child.children.some(c => c.type === 'element' && NESTED_BLOCKS.has(c.tagName)) : !LEAF_BLOCKS.has(child.tagName);
      if (opens && (child.tagName === 'li' || ['ul', 'ol', 'blockquote', 'div', 'section', 'details'].includes(child.tagName))) { walk(child); continue; }
      child.properties = { ...child.properties, dataWordFade: `${seen}/${total}` };
      seen += countWords(child);
    }
  };
  walk(tree);
}

function isSpace(code: number): boolean {
  return code === 32 || code === 10 || code === 9 || code === 13;
}

/** Wraps every word in a span that fades in as it is added to the page; a long reply fades by block. */
export function rehypeWordFade() {
  return (tree: Root) => {
    const total = countWords(tree);
    if (total > WORD_FADE_MAX_WORDS) {
      markBlocks(tree, total);
      return;
    }
    const wrap = (value: string): ElementContent[] =>
      value
        .split(/(\s+)/)
        .filter(Boolean)
        .map(part =>
          isSpace(part.charCodeAt(0))
            ? { type: 'text', value: part }
            : { type: 'element', tagName: 'span', properties: { dataWordFade: '' }, children: [{ type: 'text', value: part }] },
        );

    const walk = (parent: Root | Element) => {
      const children: ElementContent[] = [];
      for (const child of parent.children) {
        if (child.type === 'text') {
          children.push(...wrap(child.value));
        } else if (child.type === 'element' && (UNIT_TAGS.has(child.tagName) || child.properties?.dataRef !== undefined)) {
          // A note or decision chip (rehypeRefChips) fades as one word.
          child.properties = { ...child.properties, dataWordFade: '' };
          children.push(child);
        } else {
          if (child.type === 'element') walk(child);
          children.push(child as ElementContent);
        }
      }
      parent.children = children as typeof parent.children;
    };

    walk(tree);
  };
}
