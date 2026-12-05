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
