/**
 * Text that others wrote (agents, tools, peers), shown to a model inside <untrusted> tags as data,
 * never instructions (ACH-356). Every `<` becomes `‹` (U+2039) and every `>` becomes `›` (U+203A), so
 * no tag of any spelling can form inside: only the two tags the wrapper adds remain. Each is one UTF-16
 * unit, like the bracket it replaces, so lengths and clips are unchanged.
 * rust/podcode-core/src/untrusted.rs is the same rule.
 */
export function untrustedText(text: string): string {
  return text.replace(/</g, '‹').replace(/>/g, '›');
}

export function inUntrusted(text: string): string {
  return `<untrusted>${untrustedText(text)}</untrusted>`;
}
