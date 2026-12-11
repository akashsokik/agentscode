// Frozen file-format reference from c9f073eb (ACH-517); no production imports.
interface MemoryEntry { id: string; text: string; why?: string; createdAt: number; dreamId?: string }
interface ProfileEntry extends MemoryEntry { agentId?: string; from?: string }
export function renderMemory(name: string, entries: MemoryEntry[]): string {
  const lines = [
    `# What ${name} remembers`,
    '',
    `PodCode keeps this file. ${name} adds entries with the remember tool and removes them with forget; you can edit or delete them in the app.`,
  ];
  for (const entry of entries) {
    const when = new Date(entry.createdAt).toISOString().replace(/\.\d{3}Z$/, 'Z');
    // A text line that could read as a heading or a reason is escaped with a backslash.
    const dream = entry.dreamId ? ` [dream ${entry.dreamId}]` : '';
    lines.push('', `## ${entry.id} (${when})${dream}`, /^(#|Why:|\\)/.test(entry.text) ? `\\${entry.text}` : entry.text);
    if (entry.why) lines.push(`Why: ${entry.why}`);
  }
  return `${lines.join('\n')}\n`;
}

export function renderProfile(entries: ProfileEntry[]): string {
  const lines = [
    '# About the user',
    '',
    'PodCode keeps this file and gives it to every agent. Agents add what they learn about you; edit or delete entries in the app (About you, in the sidebar). A hand edit here must keep each entry under its "## <id> (<time>)" heading: lines outside an entry are dropped on the next write.',
  ];
  for (const entry of entries) {
    const when = new Date(entry.createdAt).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const tags = `${entry.agentId ? ` [agent ${entry.agentId}]` : ''}${entry.dreamId ? ` [dream ${entry.dreamId}]` : ''}`;
    // A text line that could read as a heading or a field is escaped with a backslash.
    lines.push('', `## ${entry.id} (${when})${tags}`, /^(#|Why:|From:|\\)/.test(entry.text) ? `\\${entry.text}` : entry.text);
    if (entry.why) lines.push(`Why: ${entry.why}`);
    if (entry.from) lines.push(`From: ${entry.from}`);
  }
  return `${lines.join('\n')}\n`;
}

