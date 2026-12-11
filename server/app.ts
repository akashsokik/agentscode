import { registerStorageCleanupRoutes } from './storageCleanupRoutes.ts';
import { coreProjects, mountCoreWork } from './coreWork.ts';
import { mountRustMachines, type RustMachinesBridge } from './rustMachines.ts';
import type { RendererError } from '../shared/rendererErrors.ts';
import { registerStorageRoutes } from './storageRoutes.ts';
import { checkPushGuard, redeemPushOverride } from './pushGuard.ts';
import { isOpenRoute, safeNext, USER_COOKIE, UserKey, type UserAuth } from './userAuth.ts';
import { coreRoutesElsewhere } from './coreMode.ts';
import express, { type Express, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import type { Hub } from './hub.ts';
import type { WorktreeCleanup } from '../shared/types.ts';
import { DEV_WEB_PORT, IN_DESKTOP_APP, NODE_RUNTIME, PORT, PUBLIC_PORT, ROOT_DIR } from './config.ts';
import { HttpError } from './errors.ts';
import { isDetailRepo } from './github.ts';
import { BRIDGE_HEADER, bridgeTokenMatches } from './browserBridge.ts';
import { remoteBrowserTabs, STREAM } from '../shared/remoteBrowser.ts';
import type { AgentManager } from './manager.ts';
import type { CleanupRequest, WorkTarget } from '../shared/work.ts';
import { listProjectFiles } from './fileList.ts';
import { listDirs, normalizeDir } from './projects.ts';
import { Terminals } from './terminals.ts';
import { UsageTracker } from './usage.ts';
import { gitDiff, gitStatus, listTree, readFile } from './workspace.ts';
import { readBuildId } from './buildStamp.ts';
import { registerRemoteAdminRoutes, type RemoteControl } from './remoteControl.ts';
import { INTERNAL_REMOTE_PREFIX, type InternalRemote } from './remoteServer.ts';
import { isRemoteId } from '../shared/machines.ts';
import type { LocalView, Machines } from './machines.ts';
import { trackRequests } from './stallLog.ts';
import { sendId } from '../shared/sendId.ts';
import { mountContractRoutes, type ContractHooks, type AssetRoots } from './contract.ts';
import { mountCoreRefs } from './coreRefs.ts';
import { mountCoreBrowser } from './coreBrowser.ts';
import { mountRendererError } from './desktopChannel.ts';

// ---- local-only guard ------------------------------------------------------
// This server starts coding agents with access to your files, so it only answers
// requests addressed to localhost (blocks DNS rebinding) and only accepts writes
// and sockets from localhost pages (blocks cross-site requests).

export function isLocalHost(host: string | undefined): boolean {
  if (!host) return false;
  const name = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  return name === 'localhost' || name === '127.0.0.1' || name === '::1';
}

/** Ports whose pages are PodCode's own: this server, and the Vite dev page outside the desktop app. */
// The page comes from the front door's port when it runs (ACH-258); this server's own port stays accepted.
const APP_PORTS: readonly number[] = [...new Set([PUBLIC_PORT, PORT, ...(IN_DESKTOP_APP ? [] : [DEV_WEB_PORT])])];

/**
 * Whether a request's Origin may write or open a socket: PodCode's own page (this server's port on
 * a loopback name) or, outside the desktop app, the Vite dev page. Any other local page, such as a
 * dev server open in the user's browser or in PodCode's own browser tab, cannot drive the API.
 */
export function isLocalOrigin(origin: string | undefined, ports: readonly number[] = APP_PORTS): boolean {
  if (!origin) return true; // same-origin navigations and non-browser clients
  try {
    const url = new URL(origin);
    if (url.protocol !== 'http:' || !isLocalHost(url.host)) return false;
    return ports.includes(Number(url.port || 80));
  } catch {
    return false;
  }
}

/**
 * Every /api route needs the user's key, reads included, but for the few with their own check
 * (OPEN_ROUTES: agents' tool calls, the git push check, health and sign-in). Pages and assets
 * carry no data and stay open (issue 4fc2ba28).
 */
function userOnly(auth: UserAuth) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const pathname = req.path.toLowerCase();
    if ((pathname !== '/api' && !pathname.startsWith('/api/')) || isOpenRoute(req.method, pathname) || auth.allows(req.headers)) {
      next();
      return;
    }
    res.status(401).setHeader('WWW-Authenticate', 'PodCode-User').json({ error: 'This window is not signed in to PodCode\'s server. Quit PodCode and open it again.' });
  };
}

function localOnly(req: Request, res: Response, next: NextFunction): void {
  if (!isLocalHost(req.headers.host)) {
    res.status(403).json({ error: 'PodCode only answers on localhost.' });
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD' && !(req.headers.origin === `http://${req.headers.host}` || isLocalOrigin(req.headers.origin))) {
    res.status(403).json({ error: 'Cross-origin request refused.' });
    return;
  }
  next();
}

/** The built demos /demos serves (ACH-217): docs/demos in this checkout; absent from a packaged app. */
export const DEMOS_DIR = path.join(ROOT_DIR, 'docs', 'demos');

/**
 * /demos (ACH-217): built demos from `root` for PodCode's own browser, read-only. GET and HEAD only, no
 * listing (a folder serves its index.html), no dot files, and nothing outside `root`: the real path,
 * symlinks resolved, must sit inside root's real path. Pages get a sandboxed, opaque origin, so a
 * demo's scripts run but can never use this origin's cookies or call the API as the app.
 */
export function demosRoute(root: string): RequestHandler {
  return (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.status(405).setHeader('Allow', 'GET, HEAD').type('text').send('Demos are read-only.');
      return;
    }
    const refuse = (status: number, why: string) => { res.status(status).type('text').send(why); };
    let rel: string;
    try { rel = decodeURIComponent(req.path); } catch { refuse(400, 'Not a valid path.'); return; }
    const parts = rel.split(/[\\/]+/).filter(Boolean);
    if (rel.includes('\0') || parts.some(p => p === '..' || p.startsWith('.'))) { refuse(403, 'Only files inside docs/demos are served.'); return; }
    let base: string;
    try { base = fs.realpathSync(root); } catch { refuse(404, 'No demos here.'); return; }
    let file: string;
    try {
      file = fs.realpathSync(path.join(base, ...parts));
      if (fs.statSync(file).isDirectory()) file = fs.realpathSync(path.join(file, 'index.html'));
    } catch { refuse(404, 'No such demo file.'); return; }
    if (!file.startsWith(base + path.sep)) { refuse(403, 'Only files inside docs/demos are served.'); return; }
    if (!fs.statSync(file).isFile()) { refuse(404, 'No such demo file.'); return; }
    res.sendFile(file, {
      dotfiles: 'allow', // checked above, on the request's own path; the data folder's dot path is not involved
      headers: {
        'Content-Security-Policy': "sandbox allow-scripts allow-popups; frame-ancestors 'self'",
        // An opaque origin fetches its module scripts with CORS; demo files are public docs.
        'Access-Control-Allow-Origin': '*',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      },
    });
  };
}

/**
 * Sends an image the server stored itself. The data folder is ~/.podcode, and Express refuses
 * any path with a dot folder in it unless told; the path is built from a checked attachment id
 * (server/attachments.ts), never from the request, so allowing it is safe. Stored names are never
 * reused, so the image can be cached for good, and the type comes from the bytes. The headers go
 * out with the file only: an error must not be cached for a year or labelled as an image.
 */
function sendStoredImage(res: Response, file: { path: string; mediaType: string }): void {
  res.sendFile(file.path, {
    dotfiles: 'allow',
    headers: { 'Content-Type': file.mediaType, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=31536000, immutable' },
  });
}

/** The REST API. Static files and the WebSockets are attached by createServer. */
export function createApp(
  manager: AgentManager,
  terminals = new Terminals(id => manager.project(id)),
  usage = new UsageTracker(() => manager.engineInfo()),
  // The user's key (server/userAuth.ts). The default is a key nobody holds, so a caller that
  // forgets to pass one gets an API that refuses everything rather than one that is open.
  auth: UserAuth = new UserKey(),
  // Remote access settings, pairing and devices (ACH-85): local-only routes, behind the guards below.
  remote?: RemoteControl,
  // Paired machines (ACH-88): their agents merged into this Mac's view, requests for them passed on.
  machines?: Machines,
  // The desktop window's current page's last uncaught renderer error (ACH-201), for /api/health.
  rendererError: () => RendererError | null = () => null,
  assets?: AssetRoots,
  // ACH-373: the remote app behind podcode-core's LAN listener, when the "remote" family is Rust's.
  internalRemote?: InternalRemote,
  // ACH-376: the paired machines' bridge, when podcode-core holds them (the "remote" family on Rust, core in TypeScript).
  rustMachines?: RustMachinesBridge,
  // ACH-397: the renderer error podcode-core passes on from the desktop app (no parentPort).
  onRendererError?: (error: RendererError | null) => void,
  // ACH-445: main's browser bridge token, which podcode-core reads under "core": "rust".
  bridgeToken?: string,
): Express {
  const app = express();
  app.disable('x-powered-by');
  // Routes match their case exactly, so /API/state is not /api/state (Rhea H1); the key check
  // below lower-cases the path too, so no casing reaches a route without it.
  app.set('case sensitive routing', true);
  app.use(localOnly);
  // Before every other route: it checks the user key and the device itself (userOnly covers /api only).
  if (internalRemote) app.use(INTERNAL_REMOTE_PREFIX, internalRemote.app);
  app.use(userOnly(auth));
  app.use(express.json({ limit: '2mb' }));
  // Under "core": "rust" the Rust core answers every /api route outside this server's lane (ACH-355).
  if (manager.coreIsRust) app.use(coreRoutesElsewhere);
  mountCoreRefs(app, manager, auth);
  mountCoreBrowser(app, auth, bridgeToken);
  if (onRendererError) mountRendererError(app, auth, onRendererError);
  mountCoreWork(app, manager, auth);
  mountRustMachines(app, auth, rustMachines);
  // Each request is named in the stall log while it runs (ACH-230); an MCP call by its tool and agent.
  app.use(trackRequests(undefined, req => {
    if (req.method !== 'POST' || req.path !== '/api/comms') return null;
    const auth = req.headers.authorization ?? '';
    const tool = typeof req.body?.tool === 'string' ? req.body.tool.slice(0, 60) : 'unknown';
    return `tool ${tool} by ${manager.commsCaller(auth.startsWith('Bearer ') ? auth.slice(7) : '') ?? 'an unknown caller'}`;
  }));

  // For scripts (scripts/restart-desktop.sh): that the server answers, how many agents are busy and how many
  // messages wait behind their turns (a restart must not cut those, ACH-103); nothing else.
  app.get('/api/health', (_req, res) => {
    const agents = manager.snapshot().agents;
    // queued: prompts and mail waiting behind turns. held: mail to the SuperAgent its own limits hold
    // (wake-ups off, quiet hours, a budget), left out of queued: it is stored and survives a restart,
    // and could keep a waiter from ever restarting (ACH-119). An older script reads queued alone.
    const { queued, held } = manager.queueCounts();
    // window: a window has used the key this run, so the hand-off worked (scripts/restart-desktop.sh waits for it).
    // askingUser: of the busy ones, those whose turn only waits for the user's answer to a question,
    // with nothing else running (ACH-117); busyAgents still counts them, as before.
    res.json({
      ok: true, busyAgents: agents.filter(a => a.status === 'working' || a.status === 'waiting').length,
      askingUser: manager.onlyAskingUser().length, queued, held, window: auth.windowSignedIn?.() ?? false,
      // rendererError: the window's page threw an uncaught error or its renderer ended (ACH-201), so a
      // signed-in window may still be blank; null when none. The restart verifier fails on it.
      rendererError: rendererError(),
    });
  });
  // Built demos for PodCode's own browser (ACH-217), read-only; outside /api, so no key, as pages and assets.
  app.use('/demos', demosRoute(assets?.demos ?? DEMOS_DIR));
  // The one-time sign-in link the server prints when no desktop app holds the key (npm run dev).
  app.get('/login', (req, res) => {
    if (!(auth instanceof UserKey) || !auth.redeemLoginCode(req.query.code)) {
      res.status(403).type('text').send('That sign-in link was used already or is not this run\'s. Look in the PodCode server\'s terminal for a new one.');
      return;
    }
    // Clear old host-wide credentials, but never use them, even if another port restores one.
    res.setHeader('Set-Cookie', `${USER_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'unsafe-inline'; worker-src 'self'; connect-src 'self'; frame-ancestors 'none'");
    const token = auth.newBrowserSession();
    // Only hex credentials enter the script; the next path is serialized with HTML escaped.
    const next = JSON.stringify(safeNext(req.query.to)).replace(/</g, '\\u003c');
    res.type('html').send(`<!doctype html><title>Signing in to PodCode</title><p>Signing in…</p>
<script>
(async () => {
  history.replaceState(null, '', '/login');
  await navigator.serviceWorker.register('/browser-auth-sw.js', { scope: '/' });
  const registration = await navigator.serviceWorker.ready;
  const channel = new MessageChannel();
  const saved = new Promise(resolve => channel.port1.onmessage = resolve);
  registration.active.postMessage({ type: 'podcode:sign-in', token: '${token}' }, [channel.port2]);
  await saved;
  location.replace(${next});
})().catch(() => { document.querySelector('p').textContent = 'Sign-in requires service workers and browser storage. Enable them and use a new sign-in link.'; });
</script>`);
  });

  app.get('/browser-auth-sw.js', (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    const source = assets ? path.join(assets.public, 'browser-auth-sw.js') : path.resolve(import.meta.dirname, '../public/browser-auth-sw.js');
    const built = assets ? path.join(assets.dist, 'browser-auth-sw.js') : path.resolve(import.meta.dirname, '../dist/browser-auth-sw.js');
    res.sendFile(fs.existsSync(source) ? source : built, { dotfiles: 'allow' });
  });
  app.post('/api/auth/socket-ticket', (req, res) => {
    const target = req.body?.path;
    const origin = req.headers.origin;
    if (!(auth instanceof UserKey) || typeof target !== 'string' || !/^\/ws(?:\/(?:terminal|browser)\/[\w-]{1,80})?$/.test(target) || !origin) {
      res.status(400).json({ error: 'Invalid socket ticket request.' });
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ticket: auth.socketTicket(target, origin) });
  });

  // A machine's objects (namespaced ids) go to that machine, or are refused, before this Mac's own routes.
  if (machines) app.use(machines.router());
  const view = machines?.merged() ?? ownView(manager, terminals);
  for (const route of apiRoutes(manager, terminals, usage, view)) mountRoute(app, route);

  const storage = registerStorageRoutes(app, () => manager.storageSource(), undefined, auth);
  registerStorageCleanupRoutes(app, {
    desktopExecutable: IN_DESKTOP_APP ? NODE_RUNTIME.command : undefined,
    dataDir: manager.storageSource().dataDir,
    agents: () => manager.storageSource().agents,
    projects: () => manager.storageSource().projects,
    onChange: () => storage.invalidate(),
  });
  if (remote) registerRemoteAdminRoutes(app, remote);
  if (machines) machines.registerRoutes(app);

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Not found.' });
  });

  app.use(apiError);

  return app;
}

/** An API error as JSON: an HttpError's status, 400 for a bad body, else 500 (logged). */
export function apiError(err: Error & { status?: number; type?: string }, _req: Request, res: Response, next: NextFunction): void {
  if (res.headersSent) return next(err);
  const status = err instanceof HttpError ? err.status : err.type === 'entity.parse.failed' ? 400 : (err.status ?? 500);
  if (status >= 500) console.error('[server]', err);
  const message = err.type === 'entity.too.large' ? 'That upload is too large.' : err.message || 'Server error.';
  res.status(status).json({ error: message });
}

/** One route of the API: its method, path pattern and handlers. */
export interface ApiRoute {
  method: 'get' | 'post' | 'patch' | 'delete';
  path: string;
  handlers: RequestHandler[];
}

export function mountRoute(app: Express, route: ApiRoute): void {
  app[route.method](route.path, ...route.handlers);
}

/**
 * The API's routes, in order, without registering them: the local app (createApp) mounts every
 * one behind the loopback and user-key guards; the remote listener (server/remoteServer.ts)
 * mounts only those in REMOTE_ROUTES behind its own Host, Origin and device-token guard (ACH-85).
 * A route given several paths becomes one route per path.
 */
/** This Mac's own snapshot and terminals: what the remote listener always serves (never a machine's, so no chaining). */
export function ownView(manager: AgentManager, terminals: Terminals): LocalView {
  return { snapshot: () => manager.snapshot(), terminals: () => terminals.list() };
}

export function apiRoutes(manager: AgentManager, terminals: Terminals, usage: UsageTracker, view: LocalView = ownView(manager, terminals)): ApiRoute[] {
  const routes: ApiRoute[] = [];
  const add = (method: ApiRoute['method']) => (path: string | string[], ...handlers: RequestHandler[]): void => {
    for (const p of [path].flat()) routes.push({ method, path: p, handlers });
  };
  const app = { get: add('get'), post: add('post'), patch: add('patch'), delete: add('delete') };

  const param = (req: Request, name: string): string => String(req.params[name]);
  const query = (req: Request, name: string): string => (typeof req.query[name] === 'string' ? String(req.query[name]) : '');

  app.get('/api/state', (_req, res) => {
    res.json(view.snapshot());
  });

  // The pre-push asks whether a force-push token is good (one the user approved, once), and the
  // git shim asks PodCode to put back a guard file that was changed (server/pushGuard.ts, ALL-D9).
  // With rust.json's "process" family on Rust, the core holds the tokens and files (ACH-268), and the front
  // door hands it the hooks' calls itself; these pass on any that reach here (a core without the key yet).
  app.post('/api/push-guard/redeem', async (req, res) => {
    const result = await redeemPushOverride(req.body?.token, req.body?.refs, req.body?.remote);
    res.status(result.ok ? 200 : 403).json(result);
  });
  app.post('/api/push-guard/check', async (_req, res) => { res.json({ restored: await checkPushGuard() }); });
  // Agent processes reach this through the comms MCP server; the bearer token identifies them.
  app.post('/api/comms', async (req, res) => {
    const auth = req.headers.authorization ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    res.json(await manager.commsCall(token, req.body?.tool, req.body?.args));
  });

  app.post('/api/agents', async (req, res) => {
    res.status(201).json(await manager.create(req.body ?? {}));
  });
  app.patch('/api/agents/:id', async (req, res) => {
    res.json(await manager.update(param(req, 'id'), req.body ?? {}));
  });
  app.delete('/api/agents/:id', async (req, res) => {
    const cleanup = query(req, 'worktree') || 'keep';
    if (!['keep', 'remove', 'discard'].includes(cleanup)) throw new HttpError(400, 'Unknown worktree option.');
    await manager.remove(param(req, 'id'), cleanup as WorktreeCleanup);
    res.status(204).end();
  });
  // Removed agents' archived homes (read only).
  app.get('/api/archive/agents', (_req, res) => {
    res.json(manager.archivedAgents());
  });
  // "Update to X" on a local build (ACH-239): the restart slot builds and installs the newest main.
  app.post('/api/update/local', async (req, res) => {
    res.json(await manager.localUpdate(req.body?.version));
  });
  app.get('/api/update/local', (req, res) => {
    const version = query(req, 'version');
    res.json(manager.localUpdateStatus(/^\d+\.\d+\.\d+/.test(version) ? version : undefined));
  });
  app.get('/api/agents/:id/entries', (req, res) => {
    // ?from=<entry id>: a reconnecting window resumes from an entry it has (ACH-238).
    const from = query(req, 'from');
    res.json(from ? manager.entriesFrom(param(req, 'id'), from) : manager.entries(param(req, 'id')));
  });
  app.post('/api/agents/:id/messages', async (req, res) => {
    await manager.send(param(req, 'id'), req.body?.text, req.body?.images, req.body?.mentionHints, 'local', req.body?.sendId);
    // The id said back tells the composer this server took its id (ACH-228); an older one says nothing.
    const id = sendId(req.body?.sendId);
    res.status(202).json({ ok: true, ...(id ? { id } : {}) });
  });
  // An image pasted or attached in the composer: raw bytes in, an attachment the next message can name out.
  app.post('/api/agents/:id/attachments', express.raw({ type: () => true, limit: '4mb' }), (req, res) => {
    res.status(201).json(manager.saveAttachment(param(req, 'id'), req.body, req.headers['x-file-name']));
  });
  app.get('/api/agents/:id/attachments/:file', (req, res) => {
    sendStoredImage(res, manager.attachmentFile(param(req, 'id'), param(req, 'file')));
  });
  app.get('/api/agents/:id/browser-shots/:file', (req, res) => {
    sendStoredImage(res, manager.browserShot(param(req, 'id'), param(req, 'file')));
  });
  // ACH-73: what the agent produced recently (commits, uncommitted changes, walkthroughs, reports).
  app.get('/api/agents/:id/produced', async (req, res) => {
    // ?fresh=1 when the Overview opens; otherwise a reading kept since the agent's last turn end.
    res.json(await manager.produced(param(req, 'id'), req.query.fresh === '1'));
  });
  app.get('/api/agents/:id/walkthroughs', (req, res) => {
    res.json(manager.walkthroughs(param(req, 'id')));
  });
  app.get('/api/agents/:id/walkthroughs/:wid', (req, res) => {
    res.json(manager.walkthrough(param(req, 'id'), param(req, 'wid')));
  });
  app.get('/api/agents/:id/walkthroughs/:wid/markdown', (req, res) => {
    res.type('text/markdown').send(manager.walkthroughMarkdown(param(req, 'id'), param(req, 'wid')));
  });
  app.get('/api/agents/:id/walkthroughs/:wid/images/:file', (req, res) => {
    sendStoredImage(res, manager.walkthroughImage(param(req, 'id'), param(req, 'wid'), param(req, 'file')));
  });
  app.delete('/api/agents/:id/walkthroughs/:wid', (req, res) => {
    manager.deleteWalkthrough(param(req, 'id'), param(req, 'wid'));
    res.status(204).end();
  });
  app.post('/api/agents/:id/stop', async (req, res) => {
    await manager.stop(param(req, 'id'));
    res.json({ ok: true });
  });
  app.post('/api/agents/:id/seen', (req, res) => {
    manager.seen(param(req, 'id'));
    res.json({ ok: true });
  });
  app.post('/api/agents/:id/new-session', async (req, res) => {
    await manager.newSession(param(req, 'id'));
    res.json({ ok: true });
  });
  // What the agent remembered (home/memory.md). Agents add entries with the remember tool; the app edits and deletes them.
  app.get('/api/agents/:id/memory', (req, res) => {
    res.json(manager.memory(param(req, 'id')));
  });
  app.patch('/api/agents/:id/memory/:entryId', (req, res) => {
    res.json(manager.updateMemory(param(req, 'id'), param(req, 'entryId'), req.body ?? {}));
  });
  app.delete('/api/agents/:id/memory/:entryId', (req, res) => {
    manager.forgetMemory(param(req, 'id'), param(req, 'entryId'));
    res.status(204).end();
  });
  // Dreaming: the agent's dreams and stats, Dream now, undo, and the soul proposal.
  app.get('/api/agents/:id/dreams', (req, res) => {
    res.json(manager.dreams(param(req, 'id')));
  });
  app.post('/api/agents/:id/dream', (req, res) => {
    // 409 comes back at once; a dream that starts reports through `dream` events.
    manager.dreamNow(param(req, 'id')).catch(err => console.error('[dream] Dream now failed:', (err as Error).message));
    res.status(202).json({ ok: true });
  });
  app.post('/api/agents/:id/dreams/:dreamId/undo', (req, res) => {
    res.json(manager.undoDream(param(req, 'id'), param(req, 'dreamId')));
  });
  app.post('/api/agents/:id/soul-proposal', (req, res) => {
    manager.decideSoul(param(req, 'id'), req.body?.action);
    res.json({ ok: true });
  });
  // The user profile (dataDir/user.md), shared by every agent: entries and the proposals waiting for approval.
  app.get('/api/profile', (_req, res) => {
    res.json(manager.profileView());
  });
  app.post('/api/profile', (req, res) => {
    res.json(manager.addProfile(req.body ?? {}));
  });
  app.patch('/api/profile/:entryId', (req, res) => {
    res.json(manager.updateProfile(param(req, 'entryId'), req.body ?? {}));
  });
  app.delete('/api/profile/:entryId', (req, res) => {
    res.json(manager.forgetProfile(param(req, 'entryId')));
  });
  app.post('/api/profile/proposals/:proposalId', (req, res) => {
    res.json(manager.decideProfile(param(req, 'proposalId'), req.body?.action));
  });
  // The SuperAgent: set it up, answer its questions, undo its decisions.
  app.get('/api/super', (_req, res) => {
    // With its version: a window that missed a superPatch fetches the view here (ACH-257).
    res.json(manager.flushSuper());
  });
  app.post('/api/super', async (req, res) => {
    res.json(await manager.createSuper(req.body ?? {}));
  });
  app.post('/api/super/asks/:askId', (req, res) => {
    res.json(manager.answerSuper(param(req, 'askId'), req.body ?? {}));
  });
  // The issues backlog: the user adds, edits, reorders and removes issues.
  app.post('/api/super/issues', (req, res) => {
    res.json(manager.addIssue(req.body ?? {}));
  });
  app.patch('/api/super/issues/:issueId', (req, res) => {
    res.json(manager.updateIssue(param(req, 'issueId'), req.body ?? {}));
  });
  app.delete('/api/super/issues/:issueId', (req, res) => {
    res.json(manager.removeIssue(param(req, 'issueId')));
  });
  app.post('/api/super/issues/:issueId/move', (req, res) => {
    res.json(manager.moveIssue(param(req, 'issueId'), req.body?.to));
  });
  // The Board's row actions on an issue's work (ACH-133, ACH-134): retry, release, cancel.
  for (const action of ['retry', 'release', 'cancel'] as const) {
    app.post(`/api/super/issues/:issueId/${action}`, (req, res) => {
      res.json(manager.issueAction(param(req, 'issueId'), action));
    });
  }
  // Read-only links for the issue view and the Notes tab (ACH-D43).
  app.get('/api/issues/:issueId/decisions', async (req, res) => {
    res.json(await manager.issueLinks.decisions(param(req, 'issueId')));
  });
  app.get(['/api/refs/:id/issues', '/api/notes/:id/issues'], async (req, res) => {
    res.json(await manager.issueLinks.issuesForDecision(param(req, 'id')));
  });
  // The same under the old name (ACH-D38), for a window still running the build before the rename.
  app.post('/api/super/goals', (req, res) => { res.json(manager.addIssue(req.body ?? {})); });
  app.patch('/api/super/goals/:issueId', (req, res) => { res.json(manager.updateIssue(param(req, 'issueId'), req.body ?? {})); });
  app.delete('/api/super/goals/:issueId', (req, res) => { res.json(manager.removeIssue(param(req, 'issueId'))); });
  app.post('/api/super/goals/:issueId/move', (req, res) => { res.json(manager.moveIssue(param(req, 'issueId'), req.body?.to)); });
  // Scheduled routines: the user adds, changes, confirms, turns on or off, and removes them.
  app.post('/api/super/routines', (req, res) => {
    res.json(manager.addRoutine(req.body ?? {}));
  });
  app.patch('/api/super/routines/:routineId', (req, res) => {
    res.json(manager.updateRoutine(param(req, 'routineId'), req.body ?? {}));
  });
  app.delete('/api/super/routines/:routineId', (req, res) => {
    res.json(manager.removeRoutine(param(req, 'routineId')));
  });
  app.post('/api/super/log/:actionId/undo', async (req, res) => {
    res.json(await manager.undoSuper(param(req, 'actionId')));
  });
  // The Work view (server/work.ts): read only, except cleanup, which removes exactly what the user ticked.
  app.get('/api/work', async (req, res) => {
    const id = query(req, 'project');
    // Under core=rust the core's projects, read now (ACH-410): never this server's boot copy.
    const projects = manager.coreIsRust ? await coreProjects(manager, id) : id ? [manager.project(id)] : manager.snapshot().projects;
    res.json(await manager.work.view(projects, query(req, 'fresh') === '1'));
  });
  app.post('/api/work/cleanup', async (req, res) => {
    const body = (req.body ?? {}) as Partial<CleanupRequest>;
    const project = manager.project(String(body.projectId ?? ''));
    const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, 500) : []);
    res.json(await manager.work.cleanup(project, { projectId: project.id, folders: list(body.folders), branches: list(body.branches), forceFolders: list(body.forceFolders) }));
  });
  const workTarget = (req: Request): WorkTarget => {
    const kind = query(req, 'kind');
    if (kind !== 'branch' && kind !== 'commit' && kind !== 'merge') throw new HttpError(400, 'Choose a branch or commit.');
    return { kind, id: query(req, 'id') };
  };
  app.get('/api/work/changes', async (req, res) => {
    res.json(await manager.work.changes(manager.project(query(req, 'project')), workTarget(req)));
  });
  app.get('/api/work/diff', async (req, res) => {
    res.json(await manager.work.diff(manager.project(query(req, 'project')), workTarget(req), query(req, 'path')));
  });
  // Project notes and decisions, read only: the Notes tab and the id chips.
  app.get('/api/refs', (_req, res) => {
    res.json(manager.notes.index());
  });
  app.get('/api/refs/search', (req, res) => {
    res.json({ hits: manager.notes.search(query(req, 'q'), query(req, 'code') || undefined) });
  });
  app.get('/api/refs/:id', (req, res) => {
    res.json(manager.notes.get(param(req, 'id')));
  });
  // The Pull requests page, read only: open and recently merged PRs across the projects (ACH-D43).
  app.get('/api/github/prs', async (req, res) => {
    res.json(await manager.prs.list(query(req, 'refresh') === '1'));
  });
  // One PR's changed files and commits (ACH-D52), read only for the PR on screen.
  app.get('/api/github/prs/detail', async (req, res) => {
    const repo = query(req, 'repo') ?? '';
    const number = Number(query(req, 'number'));
    // No part may be '.' or '..'; a leading dot, as in org/.github, is fine (ACH-102).
    if (!isDetailRepo(repo) || !Number.isInteger(number) || number < 1) throw new HttpError(400, 'Give a repo (owner/name) and a pull request number.');
    res.json(await manager.prs.detail(repo, number, query(req, 'refresh') === '1'));
  });
  app.get('/api/dream-stats', (_req, res) => {
    res.json(manager.dreamStats());
  });
  // The composer's `/` picker: the skills and commands the agent's engine can run.
  app.get('/api/agents/:id/commands', async (req, res) => {
    res.json(await manager.commands(param(req, 'id')));
  });

  app.post('/api/approvals/:id', (req, res) => {
    manager.resolveApproval(param(req, 'id'), req.body ?? {});
    res.json({ ok: true });
  });

  app.post('/api/conversations/:id/stop', (req, res) => {
    res.json(manager.stopConversation(param(req, 'id')));
  });

  app.post('/api/channels', (req, res) => {
    res.status(201).json(manager.createChannel(req.body ?? {}));
  });
  app.patch('/api/channels/:id', (req, res) => {
    res.json(manager.updateChannel(param(req, 'id'), req.body ?? {}));
  });
  app.delete('/api/channels/:id', (req, res) => {
    manager.removeChannel(param(req, 'id'));
    res.status(204).end();
  });
  app.get('/api/channels/:id/posts', (req, res) => {
    res.json(manager.channelPosts(param(req, 'id')));
  });
  app.post('/api/channels/:id/posts', (req, res) => {
    res.status(201).json(manager.postToChannel(param(req, 'id'), req.body?.text, req.body?.mentions, req.body?.threadId, req.body?.images, req.body?.mentionHints, req.body?.sendId));
  });
  // An image pasted or attached in a channel composer, for the user's next post there.
  app.post('/api/channels/:id/attachments', express.raw({ type: () => true, limit: '4mb' }), (req, res) => {
    res.status(201).json(manager.saveChannelAttachment(param(req, 'id'), req.body, req.headers['x-file-name']));
  });
  app.get('/api/channels/:id/attachments/:file', (req, res) => {
    sendStoredImage(res, manager.channelAttachmentFile(param(req, 'id'), param(req, 'file')));
  });
  app.post('/api/channels/:id/seen', (req, res) => {
    manager.channelSeen(param(req, 'id'));
    res.json({ ok: true });
  });

  app.post('/api/projects', (req, res) => {
    res.status(201).json(manager.addProject(req.body ?? {}));
  });
  app.patch('/api/projects/:id', (req, res) => {
    res.json(manager.renameProject(param(req, 'id'), req.body ?? {}));
  });
  // A project's lead (ACH-138, ALL-D18): the user's pick alone, on this Mac only (LOCAL_ONLY_ROUTES).
  // Not on PATCH above, which a paired device may call to rename.
  app.patch('/api/projects/:id/lead', (req, res) => {
    res.json(manager.setProjectLead(param(req, 'id'), (req.body ?? {}).leadId, { kind: 'user' }));
  });
  app.delete('/api/projects/:id', (req, res) => {
    manager.removeProject(param(req, 'id'));
    terminals.closeProject(param(req, 'id'));
    res.status(204).end();
  });

  // Agents' browser tabs as a paired Mac may see them (ACH-96): never the SuperAgent's or the user's own.
  app.get('/api/browser/tabs', (_req, res) => {
    res.json(remoteBrowserTabs(manager.browser.tabList(), manager.snapshot().agents));
  });

  // The Rust front door's families ask here whether a request would pass this server's guards, which
  // hold the user's key, browser sessions and socket tickets (ACH-266, docs/rust-migration/PLAN.md R7):
  // 200 when it would. With a projectId, that project too (404 when there is none), for the terminal
  // podcode-core starts in its folder. It changes nothing.
  app.post('/api/front/check', (req, res) => {
    const projectId = req.body?.projectId;
    if (projectId === undefined) {
      res.json({});
      return;
    }
    const project = manager.project(String(projectId));
    res.json({ project: { id: project.id, name: project.name, path: project.path } });
  });

  // Shells for the terminal panel, one project folder each. Their bytes go over /ws/terminal/<id>.
  app.get('/api/terminals', (_req, res) => {
    res.json(view.terminals());
  });
  app.post('/api/terminals', (req, res) => {
    const from = typeof req.body?.from === 'string' ? req.body.from : undefined;
    res.status(201).json(terminals.create(String(req.body?.projectId ?? ''), { cols: req.body?.cols, rows: req.body?.rows }, from));
  });
  // Which of these terminals run a program (not just the shell), so closing them asks first.
  app.get('/api/terminals/busy', (req, res) => {
    res.json(terminals.busy(query(req, 'ids').split(',').filter(Boolean).slice(0, 64)));
  });
  app.delete('/api/terminals/:id', (req, res) => {
    terminals.close(param(req, 'id'));
    res.status(204).end();
  });

  // Files and git for an agent's workspace (its worktree, or its project), or a project folder.
  const rootOf = (req: Request): { root: string; baseCommit?: string } => {
    const agent = query(req, 'agent');
    if (agent) return manager.workspaceOf(agent);
    const project = query(req, 'project');
    if (project) return { root: manager.project(project).path };
    throw new HttpError(400, 'Choose an agent or a project.');
  };
  app.get('/api/files/tree', (req, res) => {
    res.json(listTree(rootOf(req).root, query(req, 'path')));
  });
  app.get('/api/files/read', (req, res) => {
    res.json(readFile(rootOf(req).root, query(req, 'path')));
  });
  // The composer's `@` picker: every file in the workspace.
  app.get('/api/files/list', async (req, res) => {
    res.json(await listProjectFiles(rootOf(req).root));
  });
  // Git for the right panel's Changes may also read a checkout Work lists in a project (an agent on
  // all projects working there, ACH-80): only one Work exposes, checked by the Work service.
  const gitRootOf = async (req: Request): Promise<{ root: string; baseCommit?: string }> => {
    const folder = query(req, 'folder');
    if (folder) return { root: await manager.work.checkout(manager.project(query(req, 'project')), folder) };
    return rootOf(req);
  };
  app.get('/api/git/status', async (req, res) => {
    const { root, baseCommit } = await gitRootOf(req);
    res.json(await gitStatus(root, baseCommit));
  });
  app.get('/api/git/diff', async (req, res) => {
    res.json(await gitDiff((await gitRootOf(req)).root, query(req, 'path')));
  });

  // Folder picker for adding projects.
  app.get('/api/fs', (req, res) => {
    try {
      res.json(listDirs(query(req, 'path'), query(req, 'hidden') === '1'));
    } catch (err) {
      throw new HttpError(400, `Cannot open that folder: ${(err as Error).message}`);
    }
  });
  app.post('/api/fs/mkdir', (req, res) => {
    if (!req.body?.path) throw new HttpError(400, 'Folder path is empty.');
    const dir = normalizeDir(String(req.body.path));
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (err) {
      throw new HttpError(400, `Cannot create ${dir}: ${(err as Error).message}`);
    }
    res.status(201).json({ path: dir });
  });

  app.post('/api/models/refresh', async (_req, res) => {
    res.json(await manager.refreshModels());
  });

  // Subscription usage for the footer: windows and errors only, never the credentials it was read with.
  const usageEngine = (req: Request): Parameters<UsageTracker['usage']>[0] => {
    const engine = param(req, 'engine');
    if (!usage.has(engine)) throw new HttpError(404, 'No usage for that engine.');
    return engine;
  };
  app.get('/api/usage/:engine', async (req, res) => {
    res.json(await usage.usage(usageEngine(req)));
  });
  app.post('/api/usage/:engine/refresh', async (req, res) => {
    res.json(await usage.usage(usageEngine(req), true));
  });
  app.patch('/api/settings', (req, res) => {
    res.json(manager.updateSettings(req.body ?? {}));
  });

  return routes;
}

/**
 * The full server: REST API, the built web app when dist/ exists, the WebSocket that sends a
 * snapshot on connect and live events after, and one socket per terminal. The caller decides
 * where to listen. Closing the server ends its terminals.
 */
export function createServer(manager: AgentManager, hub: Hub, options: { assetRoots?: AssetRoots; distDir?: string; terminals?: Terminals; usage?: UsageTracker; bridgeToken?: string; auth?: UserAuth; remote?: RemoteControl; machines?: Machines; rendererError?: () => RendererError | null; onRendererError?: (error: RendererError | null) => void; contract?: ContractHooks; internalRemote?: InternalRemote; rustMachines?: RustMachinesBridge } = {}): http.Server {
  const terminals = options.terminals ?? new Terminals(id => manager.project(id));
  const view = options.machines?.merged() ?? ownView(manager, terminals);
  // Devices paired with this Mac get its own terminals; its windows get the machines' too (ACH-88).
  terminals.onChange(list => hub.broadcast({ type: 'terminals', terminals: list }, { type: 'terminals', terminals: view.terminals() }));
  const auth = options.auth ?? new UserKey();
  const app = createApp(manager, terminals, options.usage, auth, options.remote, options.machines, options.rendererError, options.assetRoots, options.internalRemote, options.rustMachines, options.onRendererError, options.bridgeToken);
  // Contract mode's own routes (server/contract.ts, ACH-256): only for a contract run, never in apiRoutes.
  if (options.contract) mountContractRoutes(app, auth, options.contract);
  // The app may embed its own views, but another localhost port must not frame
  // the signed-in shell. Apply before static serving, including /index.html.
  app.use((_req, res, next) => {
    res.setHeader('Content-Security-Policy', "frame-ancestors 'self'");
    next();
  });
  const dist = options.distDir;
  if (dist && fs.existsSync(path.join(dist, 'index.html'))) {
    app.use(express.static(dist, { index: false }));
    // Client-side routes all load the app shell.
    app.use((req, res, next) => {
      if (req.method === 'GET') res.sendFile('index.html', { root: dist });
      else next();
    });
  } else {
    app.get('/', (_req, res) => {
      res.type('text').send('PodCode API is running. Run `npm run dev` for the Vite dev server, or `npm start` to build and serve the app here.');
    });
  }

  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });
  // A terminal socket carries keystrokes into a shell, so it gets the same localhost guard.
  const terminalWss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });
  // A paired Mac's agent tab (ACH-96): the page sends only small JSON input.
  const browserWss = new WebSocketServer({ noServer: true, maxPayload: STREAM.maxPayload });
  // The desktop app's main process, when it attached to a server it did not start (server/browserBridge.ts).
  const bridgeWss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    const { pathname } = new URL(req.url ?? '/', 'http://localhost');
    // A paired device's socket forwarded by podcode-core (ACH-373): the internal remote app checks it.
    if (options.internalRemote && pathname.startsWith(`${INTERNAL_REMOTE_PREFIX}/`)) {
      req.url = (req.url ?? '/').slice(INTERNAL_REMOTE_PREFIX.length);
      options.internalRemote.upgrade(req, socket, head);
      return;
    }
    if (pathname === '/browser-bridge') {
      // Main sends no Origin; a web page always does, so one with an Origin is never the bridge.
      if (!options.bridgeToken || !isLocalHost(req.headers.host) || req.headers.origin !== undefined || !bridgeTokenMatches(options.bridgeToken, req.headers[BRIDGE_HEADER])) {
        socket.destroy();
        return;
      }
      bridgeWss.handleUpgrade(req, socket, head, ws => {
        const transport = { send: (message: object) => ws.send(JSON.stringify(message)) };
        const detach = manager.browser.connect(transport);
        transport.send({ type: 'browser:ping' }); // main says hello on open too; this covers a race
        ws.on('message', (data, isBinary) => {
          // A screencast frame for a paired Mac's view of a tab (ACH-96) comes as one binary message.
          if (isBinary) {
            manager.browser.receiveBinary(Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data), transport);
            return;
          }
          try { manager.browser.receive(JSON.parse(String(data)), transport); } catch { /* not JSON: ignore */ }
        });
        ws.on('close', detach);
      });
      return;
    }
    const terminalId = /^\/ws\/terminal\/([\w-]{1,64})$/.exec(pathname)?.[1];
    // Only a paired machine's tab: this Mac's own tabs are native views (electron/browser.ts).
    const browserTabId = /^\/ws\/browser\/([\w-]{1,80})$/.exec(pathname)?.[1];
    // With podcode-core holding the machines (ACH-376) this server only checks the handshake; podcode-core relays the socket.
    const remoteTab = browserTabId && isRemoteId(browserTabId) && (options.machines || options.rustMachines) ? browserTabId : null;
    // The app's sockets carry its whole state and terminals' keystrokes: the user's key too.
    if ((pathname !== '/ws' && !terminalId && !remoteTab) || !isLocalHost(req.headers.host) || !(req.headers.origin === `http://${req.headers.host}` || isLocalOrigin(req.headers.origin)) || !(auth.allows(req.headers) || (auth instanceof UserKey && auth.redeemSocketTicket(String(req.headers['sec-websocket-protocol'] ?? '').replace(/^podcode-ticket\./, ''), pathname, req.headers.origin)))) {
      socket.destroy();
      return;
    }
    if (remoteTab) {
      browserWss.handleUpgrade(req, socket, head, ws => {
        if (options.machines) void options.machines.attachBrowser(remoteTab, ws);
        // podcode-core relays the page's socket after this handshake and drops this side (ACH-376).
        else ws.close(4404, 'That machine is not reachable.');
      });
      return;
    }
    if (terminalId) {
      // A machine's terminal (ACH-88) is relayed to that machine; this Mac's are attached here.
      terminalWss.handleUpgrade(req, socket, head, ws => {
        if (options.machines && isRemoteId(terminalId)) void options.machines.attachTerminal(terminalId, ws);
        // podcode-core relays the page's socket after this handshake and drops this side (ACH-376).
        else if (options.rustMachines && isRemoteId(terminalId)) ws.close(4404, 'That terminal is not reachable.');
        else terminals.attach(terminalId, ws);
      });
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      // What changed in the SuperAgent's view goes to the windows already open first, so this one's
      // snapshot holds the version the next patch builds on (ACH-257).
      manager.flushSuper();
      hub.add(ws);
      hub.send(ws, { type: 'snapshot', data: view.snapshot() });
      hub.send(ws, { type: 'terminals', terminals: view.terminals() });
      hub.send(ws, { type: 'build', id: readBuildId(dist) });
      // Paired machines' agents' browser tabs (ACH-96); this Mac's own tabs the page has from main.
      for (const event of options.machines?.browserTabEvents() ?? []) hub.send(ws, event);
    });
  });
  // Keep idle sockets from being dropped by proxies and sleeping laptops.
  const ping = setInterval(() => {
    for (const ws of [...wss.clients, ...terminalWss.clients, ...browserWss.clients]) ws.ping();
  }, 30_000);
  ping.unref();
  server.on('close', () => {
    clearInterval(ping);
    terminals.closeAll();
    for (const ws of [...wss.clients, ...terminalWss.clients, ...browserWss.clients, ...bridgeWss.clients]) ws.terminate();
    wss.close();
    terminalWss.close();
    browserWss.close();
    bridgeWss.close();
  });
  return server;
}
