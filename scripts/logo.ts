// Writes PodCode's logo files (ACH-124, ACH-D161) from shared/logo.ts: the app icon (build/, which the
// DMG, the Dock and the README header take), the favicons (public/), and the same set for orca-site's
// PodCode page (docs/exports/orca-site/podcode/, to copy over orca-site's public/podcode/).
// tests/brandMarkPinned.test.ts checks every file is what this makes. After changing the logo:
//   node scripts/logo.ts --write
import fs from 'node:fs';
import { logoAppIcon, logoTabIcon } from '../shared/logo.ts';
import { appIconPng, tabIconPng, touchIconPng } from './logoRaster.ts';

/** An SVG file: the logo, with a note on where it comes from after the opening tag. */
const note = (svg: string, text: string) => svg.replace(/^(<svg[^>]*>)/, `$1\n  <!-- ${text} -->\n  `) + '\n';
const APP_NOTE = 'PodCode (ACH-D161): the SuperAgent\'s head as flat dots in chalk on the near-black tile, on the macOS icon grid (an 824 tile, 100 in, 185 corners). Flat: no shadow, stroke or gradient. Written by scripts/logo.ts from shared/logo.ts.';
const TAB_NOTE = 'PodCode at tab size (ACH-D161): the SuperAgent\'s head as solid cells, chalk on the near-black tile. Written by scripts/logo.ts from shared/logo.ts.';

/** Every logo file by its path in the repo. */
export function logoFiles(): Record<string, string | Buffer> {
  const appIconSvg = note(logoAppIcon(1024, 'dots'), APP_NOTE);
  const tabSvg = note(logoTabIcon(16, 'solid'), TAB_NOTE);
  const site = 'docs/exports/orca-site/podcode';
  return {
    // The app: the icon (electron-builder makes the .icns and the DMG from icon.png; the Dock and the
    // README show it), and the web app's favicons (index.html): solid at 16, dots from 32.
    'build/icon.svg': appIconSvg,
    'build/icon.png': appIconPng(1024),
    'public/favicon.svg': tabSvg,
    'public/favicon-16.png': tabIconPng(16, 'solid'),
    'public/favicon-32.png': tabIconPng(32, 'dots'),
    'public/favicon.png': tabIconPng(64, 'dots'),
    'public/apple-touch-icon.png': touchIconPng(180),
    // orca-site's public/podcode/, the same names and sizes it has: favicon.svg is also the hero's
    // 22 px eyebrow, so it is the solid one.
    [`${site}/favicon.svg`]: tabSvg,
    [`${site}/favicon-16.png`]: tabIconPng(16, 'solid'),
    [`${site}/favicon-32.png`]: tabIconPng(32, 'dots'),
    [`${site}/favicon.png`]: tabIconPng(64, 'dots'),
    [`${site}/apple-touch-icon.png`]: touchIconPng(180),
    [`${site}/icon.svg`]: appIconSvg,
    [`${site}/icon.png`]: appIconPng(256),
  };
}

if (process.argv.includes('--write')) {
  for (const [file, data] of Object.entries(logoFiles())) {
    const url = new URL(`../${file}`, import.meta.url);
    fs.mkdirSync(new URL('.', url), { recursive: true });
    fs.writeFileSync(url, data);
    console.log('wrote', file);
  }
}
