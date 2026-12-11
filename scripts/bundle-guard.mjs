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
 * Markers of a React copy, each counted across the bundle; the most any of them finds is the number of
 * copies. One alone is not enough (Rhea, ACH-200 review): Rolldown tree-shakes a second copy's unused
 * exports, so the broken 0.4.2 builds kept the second copy's internals object and hook wrappers
 * (`{H:null,A:null,T:null,S:null}`, `useSyncExternalStore=function`) but lost its
 * `__CLIENT_INTERNALS_…=` assignment. On those builds the first two count 2 and the last 1; on a
 * good build all three count 1.
 */
export const REACT_MARKERS = {
  internalsObject: /\{\s*H:\s*null,\s*A:\s*null,\s*T:\s*null,\s*S:\s*null\s*\}/g,
  useSyncExternalStore: /useSyncExternalStore\s*=\s*function/g,
  internalsExport: /__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE\s*=(?!=)/g,
};

/** A problem with the build root before bundling, or null: a node_modules inside node_modules. */
export function selfLinkProblem(root) {
  const nested = path.join(root, 'node_modules', 'node_modules');
  if (!fs.existsSync(nested) && !isLink(nested)) return null;
  return `${nested} exists. It is usually a self-link (node_modules -> node_modules) copied into a worktree, and the bundle then gets two React copies and opens to a blank window (ACH-N160). Remove it (rm ${nested}) and build again.`;
}

function isLink(file) {
  try { return fs.lstatSync(file).isSymbolicLink(); } catch { return false; }
}

/** Each marker's count across the bundled scripts in `dist`/assets. */
export function reactMarkerCounts(dist) {
  const assets = path.join(dist, 'assets');
  const counts = Object.fromEntries(Object.keys(REACT_MARKERS).map(k => [k, 0]));
  for (const name of fs.existsSync(assets) ? fs.readdirSync(assets) : []) {
    if (!name.endsWith('.js')) continue;
    const text = fs.readFileSync(path.join(assets, name), 'utf8');
    for (const [key, marker] of Object.entries(REACT_MARKERS)) counts[key] += text.match(marker)?.length ?? 0;
  }
  return counts;
}

/** How many React copies the bundle holds: the most any marker finds. */
export function reactCopies(dist) {
  return Math.max(...Object.values(reactMarkerCounts(dist)));
}

/** A problem with the bundle, or null: anything but exactly one React copy. */
export function bundleProblem(dist) {
  const counts = reactMarkerCounts(dist);
  const copies = Math.max(...Object.values(counts));
  if (copies === 1) return null;
  if (copies === 0) return `No React found in ${path.join(dist, 'assets')}: the web build did not produce the app's bundle.`;
  const found = Object.entries(counts).map(([k, n]) => `${k} ${n}`).join(', ');
  return `${copies} React copies in ${path.join(dist, 'assets')} (${found}): the app would open to a blank window. Look for a second node_modules (for example node_modules/node_modules, ACH-N160) or a duplicate react install, then build again.`;
}

// ACH-449: these packages belong to the retired TS backend (or the already bundled web app).
export const RETIRED_SERVER_PACKAGES = [
  'express', 'node-pty', '@anthropic-ai/claude-agent-sdk', '@modelcontextprotocol/sdk',
  '@openuidev/lang-core', '@openuidev/react-lang', 'mermaid', 'zod',
];

/** Reject resolved server modules, including transitive imports that bundling would otherwise hide. */
export function serverSourceGuard(root) {
  const server = path.join(fs.realpathSync(root), 'server');
  return {
    name: 'podcode-no-server-imports',
    moduleParsed({ id }) {
      if (!path.isAbsolute(id)) return;
      const relative = path.relative(server, id);
      if (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
        throw new Error(`Electron must not import retired server code: server/${relative}`);
      }
    },
  };
}

/** Refuse the old server or its dependencies in the actual unpacked app, before signing. */
export function retiredServerProblem(app, resources = path.dirname(app)) {
  if (!fs.existsSync(app)) return `Missing unpacked app: ${app}`;
  for (const relative of ['server', 'out/server', 'node', 'node.exe', 'bin/node', 'bin/node.exe']) {
    const file = path.join(app, relative);
    if (fs.existsSync(file) || isLink(file)) return `Retired TypeScript server/runtime in package: ${relative}`;
  }
  for (const name of ['node', 'node.exe']) {
    if (fs.existsSync(path.join(resources, name))) return `Retired Node server runtime in resources: ${name}`;
  }
  const inspect = modules => {
    if (!fs.existsSync(modules)) return null;
    const packages = fs.readdirSync(modules, { withFileTypes: true }).flatMap(entry => entry.name.startsWith('@') && entry.isDirectory()
      ? fs.readdirSync(path.join(modules, entry.name)).map(name => `${entry.name}/${name}`) : [entry.name]);
    for (const name of packages) {
      if (RETIRED_SERVER_PACKAGES.includes(name) || name.startsWith('@anthropic-ai/claude-agent-sdk-')) {
        return `Retired server dependency in package: ${path.relative(app, path.join(modules, name))}`;
      }
      const nested = path.join(modules, name, 'node_modules');
      if (!isLink(path.join(modules, name)) && !isLink(nested)) {
        const problem = inspect(nested);
        if (problem) return problem;
      }
    }
    return null;
  };
  return inspect(path.join(app, 'node_modules'));
}

/** Run as a script, however it was named: /tmp and /private/tmp, relative or absolute (Rhea's L1). */
function isMain() {
  try { return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1] ?? '')).href; } catch { return false; }
}

if (isMain()) {
  const [step, target] = process.argv.slice(2);
  const problem = step === 'pre' ? selfLinkProblem(target ?? process.cwd())
    : step === 'post' ? bundleProblem(target ?? path.join(process.cwd(), 'out', 'dist'))
    : 'Usage: node scripts/bundle-guard.mjs pre [root] | post [distDir]';
  if (problem) {
    process.stderr.write(`[bundle-guard] ${problem}\n`);
    process.exit(1);
  }
}
