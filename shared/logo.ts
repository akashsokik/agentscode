// PodCode's logo (ACH-D164, from the ACH-124 demo, 1d30660): the SuperAgent's head (the Square,
// shared/avatarBots.ts, the Block as a head) drawn from the avatars' own mask as solid square cells,
// the face's gaps left open, flat and in one colour. It is solid at every size and in every place:
// the app icon (the DMG and the Dock), every favicon, the notification icon, the in-app mark, the menu
// bar template and orca-site's eyebrow. ACH-D164 replaced ACH-D161's dots from 32 px up.
// Flat: no gradient, shadow or stroke. ACH-D63's placements hold: the tile for the app icon and the
// favicons, the bare mark in the theme's text colour in the app. Pure, shared by the app, the Electron
// shell and scripts/logo.ts (which writes the icon files).
import { AVATAR_MASKS, PITCH } from './avatarBots.ts';

/** The near-black tile and the chalk mark on it (as the icon had before, ACH-D63). */
export const LOGO_TILE = '#0a0a0a';
export const LOGO_CHALK = '#f5f5f5';

/** The mask the logo draws: the SuperAgent's Square head. */
export const LOGO_MASK = AVATAR_MASKS.square;

const n = (v: number) => String(Math.round(v * 100) / 100);

/** The mask's cells on the 32 grid: [x, y, size], the face's gaps left out. */
export function logoCells(): [number, number, number][] {
  return LOGO_MASK.flatMap((row, j) => [...row].flatMap((c, i) => (c === '#' ? [[i * PITCH, j * PITCH, PITCH] as [number, number, number]] : [])));
}

/**
 * Cells of the 9 x 9 grid as one path on the 32 grid: a square per cell, no rounding, so neighbours
 * join without a seam. The logo's solid mark, and every avatar in the solid style (ACH-126).
 */
export function cellsPath(cells: readonly (readonly [number, number])[]): string {
  return cells.map(([i, j]) => `M${n(i * PITCH)} ${n(j * PITCH)}h${n(PITCH)}v${n(PITCH)}h${n(-PITCH)}z`).join('');
}

/** A mask's cells marked `ch` ('#' the head, 'o' the face's gaps), as [column, row]. */
export function maskCells(mask: readonly string[], ch = '#'): [number, number][] {
  return mask.flatMap((row, j) => [...row].flatMap((c, i) => (c === ch ? [[i, j] as [number, number]] : [])));
}

/** The solid cells as one path, so neighbouring cells join without a seam: the Square's, drawn as every solid head is. */
export function logoSolidPath(): string {
  return cellsPath(maskCells(LOGO_MASK));
}

/** The logo's inner SVG on the 32 grid, in one colour: the solid cells. */
export function logoInner(fill: string): string {
  return `<path d="${logoSolidPath()}" fill="${fill}"/>`;
}

const svg = (px: number, viewBox: string, inner: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="${viewBox}">${inner}</svg>`;
const in32 = (x: number, y: number, w: number, inner: string) => `<svg x="${x}" y="${y}" width="${w}" height="${w}" viewBox="0 0 32 32">${inner}</svg>`;

/** The macOS app icon: the 824 tile on the 1024 grid with the mark in its 600 box (the DMG and Dock too). */
export const logoAppIcon = (px = 1024) =>
  svg(px, '0 0 1024 1024', `<rect x="100" y="100" width="824" height="824" rx="185" fill="${LOGO_TILE}"/>${in32(212, 212, 600, logoInner(LOGO_CHALK))}`);

/** The favicon and the site's eyebrow: the 16 tile with the mark in its 12 box. */
export const logoTabIcon = (px: number) =>
  svg(px, '0 0 16 16', `<rect width="16" height="16" rx="3.5" fill="${LOGO_TILE}"/>${in32(2, 2, 12, logoInner(LOGO_CHALK))}`);

/** The bare mark in one colour (the notification icon; the app draws BrandMark the same way). */
export const logoMark = (px: number, fill: string) => svg(px, '0 0 32 32', logoInner(fill));
