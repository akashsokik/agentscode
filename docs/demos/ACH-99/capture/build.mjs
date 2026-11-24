// Builds the demo's two generated files from PodCode's own sources, so the page uses the app's
// tokens, icons and avatars rather than lookalikes:
//   app.css   - web/styles.css through Tailwind 4, over the classes demo.js and index.html use;
//   assets.js - the hugeicons glyphs by the names web/mono/icons.tsx gives them (stroke 1.75), and
//               each demo agent's avatar drawn by shared/avatar.ts (the AgentAvatar fit look).
// Run from the repo root, with node_modules: node docs/demos/ACH-99/capture/build.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile } from '@tailwindcss/node';
import { Scanner } from '@tailwindcss/oxide';
import * as hugeicons from '@hugeicons/core-free-icons';

const here = path.dirname(fileURLToPath(import.meta.url));
const demo = path.resolve(here, '..');
const repo = path.resolve(demo, '../../..');

// --- Icons: web/mono/icons.tsx name -> hugeicons glyph ----------------------------------------------
const ICONS = {
  Palette: 'PaintBoardIcon', MessageMultiple: 'MessageMultiple01Icon', Bot: 'BotIcon', Sparkles: 'SparklesIcon',
  Clock: 'Clock01Icon', Folder: 'Folder01Icon', Info: 'InformationCircleIcon',
  ArrowLeft: 'ArrowLeft01Icon', Plus: 'Add01Icon', Search: 'Search01Icon',
  Settings: 'Settings01Icon', PanelLeft: 'LayoutAlignLeftIcon', PanelRight: 'LayoutAlignRightIcon',
  StickyNote: 'Note01Icon', Copy: 'Copy01Icon', RefreshCw: 'Refresh01Icon', CircleDashed: 'CircleDashedIcon',
  GitPullRequest: 'GitPullRequestIcon', GitBranch: 'GitBranchIcon', ArrowUp: 'ArrowUp01Icon',
  ImagePlus: 'ImageAdd01Icon', MoreHorizontal: 'MoreHorizontalIcon', ChevronDown: 'ArrowDown01Icon',
  Check: 'Tick02Icon', X: 'Cancel01Icon',
  ClipboardPaste: 'ClipboardPasteIcon', LoaderCircle: 'Loading03Icon', ExternalLink: 'LinkSquare02Icon',
  // New in this demo (not yet in web/mono/icons.tsx): the two Settings sections, scanning and the unreachable mark.
  Wifi: 'Wifi01Icon', WifiOff: 'WifiDisconnected02Icon', Computer: 'ComputerIcon',
  QrCodeScan: 'QrCodeScanIcon',
  // ACH-99: the sidebar's own (web/mono/icons.tsx ChevronRight, Maximize2, Minimize2, FolderOpen).
  ChevronRight: 'ArrowRight01Icon', Maximize2: 'ArrowExpand01Icon', Minimize2: 'ArrowShrink02Icon', FolderOpen: 'FolderOpenIcon',
};
const kebab = k => k.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`);
function svgIcon(name) {
  const data = hugeicons[ICONS[name]];
  if (!data) throw new Error(`No hugeicon ${ICONS[name]} for ${name}`);
  const body = data.map(([tag, attrs]) => `<${tag} ${Object.entries(attrs).filter(([k]) => k !== 'key')
    .map(([k, v]) => `${kebab(k)}="${k === 'strokeWidth' ? 1.75 : v}"`).join(' ')}/>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" aria-hidden="true" CLASS>${body}</svg>`;
}

// --- Avatars: shared/avatar.ts, as AgentAvatar draws them in the sidebar (fit, colour) ---------------
const avatar = await import(path.join(repo, 'shared/avatar.ts'));
const prefs = await import(path.join(repo, 'web/avatarStylePreference.ts'));
const fit = await import(path.join(repo, 'web/ui/avatarFit.ts'));
const AGENTS = {
  // On the laptop.
  Ada: { id: 'demo-ada', role: 'dev' }, Cy: { id: 'demo-cy', role: 'dev' }, Fen: { id: 'demo-fen', role: 'dev' },
  Rhea: { id: 'demo-rhea', role: 'reviewer' }, SuperAgent: { id: 'demo-super', role: 'super' },
  // On the Mac mini.
  Dee: { id: 'demo-dee', role: 'lead' }, Hal: { id: 'demo-hal', role: 'dev' }, Kai: { id: 'demo-kai', role: 'reviewer' },
  Ivy: { id: 'demo-ivy', role: 'reviewer' }, Bo: { id: 'demo-bo', role: 'scout' }, Jun: { id: 'demo-jun', role: 'dev' },
  // ACH-99: more agents for long lists, and the offline machine's.
  Max: { id: 'max-7f3', role: 'dev' }, Ola: { id: 'ola-22c', role: 'tester' }, Pip: { id: 'pip-91a', role: 'dev' }, Sam: { id: 'sam-4d0', role: 'scout' },
};
function svgAvatar(agent, small) {
  const look = avatar.agentLook(agent);
  const parts = prefs.colourParts(look, avatar.avatarParts(look, 'calm', small));
  const bodies = parts.filter(p => p.kind === 'body').map(p => `<path d="${p.d}" fill="${p.fill}"/>`).join('');
  const eyes = parts.filter(p => p.kind === 'eye').map(p => `<rect x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" rx="${p.w / 2}" fill="${p.fill}"/>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" aria-hidden="true" CLASS><g transform="${fit.avatarFitTransform(look.shape)}">${bodies}<g transform="${avatar.avatarEyeTransform(look)}">${eyes}</g></g></svg>`;
}

// web/ui/BrandMark.tsx: the SuperAgent look, always in ink, at size-4.
function svgBrand() {
  const look = avatar.SUPER_LOOK;
  const parts = prefs.inkParts(avatar.avatarParts(look, "calm", true));
  const bodies = parts.filter(p => p.kind === "body").map(p => `<path d="${p.d}" fill="${p.fill}"/>`).join("");
  const eyes = parts.filter(p => p.kind === "eye").map(p => `<rect x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" rx="${p.w / 2}" fill="${p.fill}"/>`).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" aria-hidden="true" CLASS>${bodies}<g transform="${avatar.avatarEyeTransform(look)}">${eyes}</g></svg>`;
}

const assets = {
  icons: Object.fromEntries(Object.keys(ICONS).map(n => [n, svgIcon(n)])),
  avatars: Object.fromEntries(Object.entries(AGENTS).map(([n, a]) => [n, { small: svgAvatar(a, true), large: svgAvatar(a, false) }])),
  brand: svgBrand(),
};
fs.writeFileSync(path.join(demo, 'assets.js'),
  `// Generated by capture/build.mjs: hugeicons (MIT) by web/mono/icons.tsx's names, and avatars from shared/avatar.ts.\nwindow.ASSETS = ${JSON.stringify(assets)};\n`);

// --- CSS: the app's stylesheet, compiled over this demo's class names --------------------------------
const input = fs.readFileSync(path.join(repo, 'web/styles.css'), 'utf8');
const compiler = await compile(input, { base: path.join(repo, 'web'), onDependency: () => {} });
const scanner = new Scanner({ sources: [
  { base: demo, pattern: 'demo.js', negated: false },
  { base: demo, pattern: 'index.html', negated: false },
] });
const css = compiler.build(scanner.scan());
fs.writeFileSync(path.join(demo, 'app.css'), `/* Generated by capture/build.mjs from web/styles.css (Tailwind 4) over this demo's classes. */\n${css}`);
console.log('assets.js', Object.keys(assets.icons).length, 'icons', Object.keys(assets.avatars).length, 'avatars; app.css', (css.length / 1024).toFixed(0), 'KB');
