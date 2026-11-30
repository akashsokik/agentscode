import { logoSolidPath } from '../../shared/logo.ts';

const SOLID = logoSolidPath();

/**
 * The app's mark at 16px (the sidebar, the update card): PodCode's logo as solid cells (ACH-D164,
 * shared/logo.ts), the face's gaps open, in the theme's text colour, still. The app icon
 * (build/icon.svg), every favicon and the menu bar icon (electron/trayMark.ts) draw the same cells.
 * It does not follow Appearance > Avatars (ACH-D64): a logo is always ink.
 */
export function BrandMark() {
  return (
    <svg viewBox="0 0 32 32" aria-hidden focusable="false" className="shrink-0 select-none size-4">
      <path d={SOLID} fill="var(--color-content)" />
    </svg>
  );
}
