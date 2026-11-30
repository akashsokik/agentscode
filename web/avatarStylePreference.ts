// The Avatars setting (Appearance: Colour or Ink, ACH-46, ACH-D64), as values: no DOM, so it is
// tested directly (web/avatarStyle.ts stores it, web/ui/Avatar.tsx draws it).
import { AVATAR_FILL, AVATAR_INK, AVATAR_LEAD_INK, type AvatarLook, type AvatarPart } from '../shared/avatar.ts';

export type AvatarStyle = 'colour' | 'ink';

/** The stored choice: anything unknown (or nothing yet) is Colour, the default. Pure, tested. */
export function parseAvatarStyle(value: string | null): AvatarStyle {
  return value === 'ink' ? 'ink' : 'colour';
}

/**
 * An avatar drawn in ink, the SuperAgent included (ACH-D64): every disc of a bot head in the theme's
 * text colour, so the light still shows in how strong each dot is (AVATAR_LEAD_INK, the ink ACH-D60
 * gave the SuperAgent). A mark's body is the text colour and its eyes the page colour. Shapes and
 * moods stay as they are; only the fills change. Pure, tested.
 */
export function inkParts(parts: readonly AvatarPart[]): AvatarPart[] {
  return parts.map(part => {
    if (part.kind === 'lid') return { ...part, ink: AVATAR_LEAD_INK.body, fill: AVATAR_LEAD_INK.body };
    return { ...part, fill: part.kind === 'eye' ? AVATAR_LEAD_INK.eye : AVATAR_LEAD_INK.body };
  });
}

/**
 * An avatar drawn in colour, the SuperAgent included (ACH-D64): a bot head's colour discs (and its
 * lids') in its own colour over the ink discs; a mark's body in its colour with the near-black pills.
 * The SuperAgent's head then takes its violet back (the colour it had before ACH-43); everyone else
 * is drawn as avatarParts already draws them. Outside the app (the logo, the tray and notification
 * icons) the SuperAgent stays ink: those draw avatarParts directly. Pure, tested.
 */
export function colourParts(look: AvatarLook, parts: readonly AvatarPart[]): AvatarPart[] {
  const colour = AVATAR_FILL[look.color];
  return parts.map(part => {
    if (part.kind === 'lid') return { ...part, fill: colour };
    if (part.kind === 'dots') return part.layer === 'colour' ? { ...part, fill: colour } : part;
    return { ...part, fill: part.kind === 'body' ? colour : AVATAR_INK };
  });
}
