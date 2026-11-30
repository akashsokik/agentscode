import { logoSolidPath } from '../../shared/logo.ts';

const SOLID = logoSolidPath();

/**
 * The app's mark at 16px (the sidebar, the update card): PodCode's logo as solid cells (ACH-D161,
 * shared/logo.ts), the face's gaps open, in the theme's text colour, still. At this size dots blur, so
 * the cells are filled; the app icon (build/icon.svg) and the 32 px favicon draw the same head as
 * dots, and the menu bar icon (electron/trayMark.ts) and the 16 px favicon as these cells. It does not
 * follow Appearance > Avatars (ACH-D64): a logo is always ink.
 */
export function BrandMark() {
  return (
    <svg viewBox="0 0 32 32" aria-hidden focusable="false" className="shrink-0 select-none size-4">
      <path d={SOLID} fill="var(--color-content)" />
    </svg>
  );
}
