/**
 * What a paired Mac is called on screen (ACH-D135): a host name such as "Akashs-Mac-mini.local"
 * shows as "Akashs Mac mini" (".local" dropped, hyphens to spaces), keeping the " (address)" the
 * server adds when two machines would share a name. A name without ".local" is one the user gave
 * it, and shows as written. Display only: stored names, uniqueness and matching stay on the raw name.
 */
export function friendlyMachineName(name: string): string {
  const raw = name.trim();
  const host = /^(.*?)\.local(\s*\([^()]*\))?$/i.exec(raw);
  if (!host) return raw;
  const friendly = host[1].replace(/-+/g, ' ').replace(/\s+/g, ' ').trim();
  return friendly ? `${friendly}${host[2] ? ` ${host[2].trim()}` : ''}` : raw;
}
