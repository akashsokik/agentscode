# PodCode's logo for orca-site (ACH-124, ACH-D161)

`podcode/` replaces the files in orca-site's `public/podcode/` with PodCode's new logo: the
SuperAgent's head as flat dots from 32 px up, and as solid cells at 16 to 22 px. The names and sizes
match what the site has, so a copy over them is all the page needs. `scripts/logo.ts` writes them from
`shared/logo.ts`, as it writes the app's own icons, and `tests/brandMarkPinned.test.ts` checks they
match.

| File | What it is | Where the site uses it |
|---|---|---|
| `favicon.svg` | Solid cells on the near-black tile (16 grid) | The tab icon, and the hero's 22 px eyebrow (`<img src="/podcode/favicon.svg" width="22">`) |
| `favicon-16.png` | Solid, 16 px | New: optional `<link rel="icon" sizes="16x16">` |
| `favicon-32.png` | Dots, 32 px | New: optional `<link rel="icon" sizes="32x32">` |
| `favicon.png` | Dots, 64 px | `<link rel="icon" sizes="64x64">` |
| `apple-touch-icon.png` | Dots on a full near-black square, 180 px | `<link rel="apple-touch-icon">` |
| `icon.svg`, `icon.png` | The app icon: dots on the tile; 1024 grid, 256 px PNG | Where the page shows the app icon |

The `?v=2` on the site's icon links will want a new value (`?v=3`), so browsers fetch the new ones.
