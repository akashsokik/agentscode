# ACH-128: PodCode's logo in solid square cells at every size

ACH-D164 replaces ACH-D161's rule of dots from 32 px up. The logo is now the solid cells
(`logoSolidPath`, from the approved ACH-124 artwork) at every size and in every place:
- the app icon (`build/icon.svg` and `icon.png`, which electron-builder turns into the .icns, the DMG
  and the Dock icon);
- every favicon and the touch icon;
- the notification icon;
- the in-app mark and the menu bar template;
- orca-site's export.

The tile, the chalk and the geometry are as before. Flat. Every file is written by
`node scripts/logo.ts --write`.

- `comparison-dark.png` and `comparison-light.png`: before (main 4747976) on the left, after on the
  right. Rows, top to bottom:
  - the icon at 256, Dock 128 and Dock 64 (the 1024 icon box-filtered down);
  - the touch icon at 180;
  - the favicons at 64, 32 (and 4x) and 16 (and 8x).

  The 16 px favicon was already solid, so it is unchanged.
- `png/`: each picture at its true size, `-before` and `-after`, including `icon-1024`.

The Dock caches icons. After the app is rebuilt and restarted, logging out and back in may be needed
to see the new one.

Rebuild: `node docs/demos/ACH-128/build.mjs` (no browser; the before files come from git).
