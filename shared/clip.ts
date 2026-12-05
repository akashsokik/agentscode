/**
 * Flatten whitespace and clip without splitting a UTF-16 surrogate pair. Preserve the callers'
 * existing convention: max is the clipping threshold, with max - 1 units kept before the suffix.
 */
export function clip(text: string, max: number, suffix = '…'): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  let end = max - 1;
  const last = flat.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${flat.slice(0, end)}${suffix}`;
}

/**
 * text.slice(0, max) by UTF-16 units, one unit shorter when the cut would split a surrogate pair:
 * an emoji the cut lands in is dropped whole, never left as half a character (ACH-337). Nothing is
 * flattened or added. podcode-core's remote_view.rs slices the same way.
 */
export function sliceUnits(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}
