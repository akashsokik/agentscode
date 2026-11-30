// The Avatars setting (Appearance: Colour or Ink, ACH-46, ACH-D64; Dots or Solid and the tile, ACH-126),
// as values: no DOM, so it is tested directly (web/avatarStyle.ts stores it, web/ui/Avatar.tsx draws it).
import { AVATAR_FILL, AVATAR_INK, AVATAR_LEAD_INK, type AvatarLook, type AvatarPart } from '../shared/avatar.ts';

export type AvatarStyle = 'colour' | 'ink';

/** The stored choice: anything unknown (or nothing yet) is Colour, the default. Pure, tested. */
export function parseAvatarStyle(value: string | null): AvatarStyle {
  return value === 'ink' ? 'ink' : 'colour';
}

/** How a bot head's cells are drawn (ACH-126, ACH-D163): the dot-matrix discs, or solid square cells. */
export type AvatarShape = 'dots' | 'solid';

/** What sits behind an avatar (ACH-126, ACH-D163): nothing, a dark tile, or a tile tinted in its colour. */
export type AvatarTile = 'none' | 'dark' | 'tinted';

/** The defaults (ACH-D163): Solid on a Dark tile, for everyone who has not picked, existing users too. */
export const DEFAULT_AVATAR_SHAPE: AvatarShape = 'solid';
export const DEFAULT_AVATAR_TILE: AvatarTile = 'dark';

/** The stored shape: anything unknown (or nothing yet) is Solid. Pure, tested. */
export function parseAvatarShape(value: unknown): AvatarShape {
  return value === 'dots' || value === 'solid' ? value : DEFAULT_AVATAR_SHAPE;
}

/** The stored tile: anything unknown (or nothing yet) is Dark. Pure, tested. */
export function parseAvatarTile(value: unknown): AvatarTile {
  return value === 'none' || value === 'dark' || value === 'tinted' ? value : DEFAULT_AVATAR_TILE;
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
 * is drawn as avatarParts already draws them. Drawn directly, without this, the SuperAgent is ink.
 * PodCode's logo is not an avatar: it is shared/logo.ts (ACH-D161). Pure, tested.
 */
export function colourParts(look: AvatarLook, parts: readonly AvatarPart[]): AvatarPart[] {
  const colour = AVATAR_FILL[look.color];
  return parts.map(part => {
    if (part.kind === 'lid') return { ...part, fill: colour };
    if (part.kind === 'dots') return part.layer === 'colour' ? { ...part, fill: colour } : part;
    return { ...part, fill: part.kind === 'body' ? colour : AVATAR_INK };
  });
}
