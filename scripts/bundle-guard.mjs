#!/usr/bin/env node
// ACH-200: stop a desktop build that would open to a blank window. On 2026-12-04 every 0.4.2 app built
// in a /tmp worktree bundled two React copies ("Cannot read properties of null (reading
// 'useSyncExternalStore')"): a self-link, node_modules/node_modules -> node_modules, had been copied
// into the worktrees (ACH-N160). Run by build:desktop only (dist:mac, dist:win and dist:linux go
// through it), never by npm run dev.
//
//   node scripts/bundle-guard.mjs pre  [root]       before vite build: no node_modules self-link
//   node scripts/bundle-guard.mjs post [distDir]    after vite build: one React copy in the bundle

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Each React copy assigns its client internals once, in the react package itself; react-dom and
 * libraries only read them. So this counts copies, where `useSyncExternalStore=function` (the old
 * check) could also match a shim that defines its own.
 */
const REACT_COPY = /__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE\s*=(?!=)/g;

/** A problem with the build root before bundling, or null: a node_modules inside node_modules. */
export function selfLinkProblem(root) {
  const nested = path.join(root, 'node_modules', 'node_modules');
  if (!fs.existsSync(nested) && !isLink(nested)) return null;
  return `${nested} exists. It is usually a self-link (node_modules -> node_modules) copied into a worktree, and the bundle then gets two React copies and opens to a blank window (ACH-N160). Remove it (rm ${nested}) and build again.`;
}

function isLink(file) {
  try { return fs.lstatSync(file).isSymbolicLink(); } catch { return false; }
}

/** How many React copies the bundled scripts in `dist`/assets hold. */
export function reactCopies(dist) {
  const assets = path.join(dist, 'assets');
  let copies = 0;
  for (const name of fs.existsSync(assets) ? fs.readdirSync(assets) : []) {
    if (!name.endsWith('.js')) continue;
    copies += fs.readFileSync(path.join(assets, name), 'utf8').match(REACT_COPY)?.length ?? 0;
  }
  return copies;
}

/** A problem with the bundle, or null: anything but exactly one React copy. */
export function bundleProblem(dist) {
  const copies = reactCopies(dist);
  if (copies === 1) return null;
  if (copies === 0) return `No React found in ${path.join(dist, 'assets')}: the web build did not produce the app's bundle.`;
  return `${copies} React copies in ${path.join(dist, 'assets')}: the app would open to a blank window. Look for a second node_modules (for example node_modules/node_modules, ACH-N160) or a duplicate react install, then build again.`;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [step, target] = process.argv.slice(2);
  const problem = step === 'pre' ? selfLinkProblem(target ?? process.cwd())
    : step === 'post' ? bundleProblem(target ?? path.join(process.cwd(), 'out', 'dist'))
    : 'Usage: node scripts/bundle-guard.mjs pre [root] | post [distDir]';
  if (problem) {
    process.stderr.write(`[bundle-guard] ${problem}\n`);
    process.exit(1);
  }
}
