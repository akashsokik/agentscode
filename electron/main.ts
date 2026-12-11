/**
 * The PodCode desktop app: a window on the PodCode server. It starts podcode-core, the front door,
 * and the bundled server (compiled to out/server) behind it, and opens a window once it listens.
 * With rust.json's "server": "none" under "core": "rust" (R13c, ACH-447) it starts podcode-core
 * alone: no TypeScript server, no stdin line to one, and quitting stops the core itself.
 * When a PodCode server already answers on the port (say `npm run dev`), the window opens
 * on that one instead, so two servers never share ~/.podcode. Ported from Agent Office.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { app, autoUpdater as nativeUpdater, BrowserWindow, dialog, ipcMain, Menu, safeStorage, session, shell, type IpcMainEvent, type IpcMainInvokeEvent, type MenuItemConstructorOptions } from 'electron';
import { isLocalUrl } from '../shared/browser.ts';
import { withoutScriptOverrides } from '../server/envHygiene.ts';
import { USER_HEADER, USER_TOKEN_MESSAGE } from '../server/userAuth.ts';
import { DESKTOP_STDIN_ENV } from '../server/desktopChannel.ts';
import { CoreChannel, type Payload } from './core-protocol.ts';
import { SECRET_MESSAGE, type SecretReply, type SecretRequest } from '../server/machineSecrets.ts';
import { LOCAL_NETWORK_SETTINGS_URL } from '../shared/machines.ts';
import { LAN_MESSAGE } from '../server/lanProtocol.ts';
import { LocalNetworkCheck } from '../server/localNetwork.ts';
import { LanRelays } from './lanRelay.ts';
import { PairingLinks, pairingLinkFromArgv } from './pairingLinks.ts';
import { BrowserError, BrowserHost, type Rect } from './browser.ts';
import { BrowserBridge } from './bridge.ts';
import { checkForUpdates, installUpdate, onUpdateChange, startUpdater, updateSnapshot } from './updater.ts';
import { startSuperBridge, stopSuperBridge } from './superTray.ts';
import { QuickWindow } from './quickWindow.ts';
import { captureApp } from './appShot.ts';
import { ZoomKeyCapture } from '../shared/viewerKeys.ts';
import { RENDERER_ERROR_MESSAGE } from '../shared/rendererErrors.ts';
import { RendererErrorLog } from './rendererErrors.ts';
import { coreAssetRoots, coreBinaryPath, freePort, NO_TYPESCRIPT, startFrontDoor, watchFrontDoor, type CoreSidecar } from './coreSidecar.ts';
import { resolveDataDir } from '../server/dataDir.ts';
import { readRustSwitches, typescriptServer } from '../server/rustSwitches.ts';
import { packagedCoreOnly } from './coreStartup.ts';

// The app was called AgentsCode before 0.3.0, and Electron names the userData folder after the app.
// That folder holds the window's localStorage (layout, drafts), the integrated browser's logins
// (persist:agentscode-browser) and the single-instance lock. Keeping its old name means an update
// keeps all of that, and an old AgentsCode.app and a PodCode.app can never run at once. Set before
// anything reads userData, and before requestSingleInstanceLock below.
app.setPath('userData', path.join(app.getPath('appData'), 'AgentsCode'));

const PORT = Number(process.env.PORT ?? 4320);
const ORIGIN = `http://127.0.0.1:${PORT}`;
/** How long the server gets to stop its agents before the app quits anyway. */
const SHUTDOWN_GRACE_MS = 8000;
/** How long a fresh server gets to start listening before the app gives up. */
const START_TIMEOUT_MS = 60_000;
/** The line server/index.ts logs once it listens. */
const READY_LINE = 'PodCode is open at';

let server: ChildProcess | null = null;
/** The Rust front door (ACH-258): podcode-core on PORT, always (ACH-397), stopped with the app. */
let core: CoreSidecar | null = null;
/** The TypeScript server's own port behind the front door. */
let upstreamPort: number | null = null;
/**
 * Whether a TypeScript server runs behind the core: false with rust.json's "server": "none" under
 * "core": "rust" (R13c, ACH-447), read as the core starts. Startup, quit and the updater all go by it.
 */
let withServer = true;
/** The user's key, once podcode-core published it: the server gets it too, again after a restart (ACH-397). */
let userKey: string | null = null;
/** The core's relay key (ACH-421): for the server only, over its stdin; never in a window's requests. */
let relayKey: string | null = null;

/** The browser bridge's token for this run (ACH-397): to the server over its stdin, never a file. */
const bridgeToken = randomBytes(32).toString('hex');

/**
 * Before the server starts (ACH-397, PLAN section 4.7): podcode-core is the front door on PORT, always,
 * and the server runs behind it on a free loopback port. Main talks to the core over the desktop
 * channel on its stdin and stdout (electron/core-protocol.ts): the core makes the user's key and
 * publishes it here before it binds; it passes on the server's LAN and sealing requests, which main
 * answers as it answered over parentPort; and it gets the renderer error. Resolves once it listens;
 * rejects when it cannot start (there is no fallback: the server holds no key of its own here).
 */
async function startCore(): Promise<void> {
  const dataDir = resolveDataDir();
  // Main always starts podcode-core in front (ACH-397): the core is Rust's unless rust.json says "ts" (ACH-350).
  const switches = readRustSwitches(dataDir, { frontDoor: true });
  const coreOnly = packagedCoreOnly({ packaged: app.isPackaged, appRoot: app.getAppPath(), dataDir, switches, log: warning => console.error(`[podcode-core] ${warning}`) });
  if (switches.warning && !coreOnly) console.error(`[podcode-core] ${switches.warning}`);
  const binary = coreBinaryPath({ packaged: app.isPackaged, resourcesPath: process.resourcesPath, appRoot: app.getAppPath() });
  if (!binary) throw new Error('podcode-core is not built here (npm run build:core).');
  withServer = typescriptServer(switches) && !coreOnly;
  // No TypeScript server (R13c): no port for one either; the core passes nothing on (NO_TYPESCRIPT).
  const upstream = withServer ? await freePort() : NO_TYPESCRIPT;
  const start = async () => {
    const started = await startFrontDoor({
      binary, publicPort: PORT, upstreamPort: upstream, dataDir, coreOnly, desktopRuntime: process.execPath, assets: coreAssetRoots(app.getAppPath()),
      log: line => console.error(`[podcode-core] ${line}`), channel: (from, to) => attachChannel(new CoreChannel(from, to, coreHandlers)),
    });
    console.log(`podcode-core is the front door on 127.0.0.1:${PORT}, ${withServer ? `to the server on ${upstream}` : 'with no TypeScript server behind it'} (pid ${started.pid}, ${Math.round(started.startMs)} ms)`);
    return started;
  };
  core = await start();
  upstreamPort = upstream;
  // It should never stop while the app runs: it is started again on the same ports, with a new key
  // the server is given too; when that keeps failing the app cannot go on (ACH-258 L2, ACH-397).
  watchFrontDoor(core, {
    start, publicPort: PORT, upstreamPort: upstream, quitting: () => quitting,
    onCore: next => { core = next; },
    onGiveUp: () => fatal('PodCode stopped', 'podcode-core, the front door, stopped and could not be started again.'),
    log: line => console.error(`[podcode-core] ${line}`),
  });
}

/** The core's channel now (a restarted core gets a new one), for the renderer error. */
let channel: CoreChannel | null = null;

/** What the core asks of main, and tells it: the key, LAN relays, sealing (as parentPort carried them). */
const coreHandlers = {
  request(payload: Payload & { id: string }, reply: (answer: Payload & { id?: string }) => void): void {
    if (payload.type === USER_TOKEN_MESSAGE && typeof payload.token === 'string' && /^[a-f0-9]{64}$/.test(payload.token) && typeof payload.relayKey === 'string' && /^[a-f0-9]{64}$/.test(payload.relayKey)) {
      relayKey = payload.relayKey;
      useUserKey(payload.token);
      // The browser bridge's token goes to the core with the acknowledgement (ACH-476), over the
      // channel alone, as the server gets it over its stdin: never a file, argv or env.
      reply({ type: USER_TOKEN_MESSAGE, ok: true, bridgeToken });
      return;
    }
    if (payload.type === LAN_MESSAGE) {
      void lanRelays.handle(payload, answer => reply(answer as unknown as Payload));
      return;
    }
    if (payload.type === SECRET_MESSAGE) answerSecret(payload as Partial<SecretRequest>, answer => reply(answer as unknown as Payload));
  },
  // The paired machines, and a pairing relay done: no answer.
  event(payload: Payload): void {
    if (payload.type === LAN_MESSAGE) void lanRelays.handle(payload, () => {});
  },
};

function attachChannel(next: CoreChannel): void {
  channel = next;
  // A core started again still hears about the page that is showing (ACH-201).
  if (rendererErrors.last) postRendererError(rendererErrors.last);
  void next.closed().then(() => {
    if (channel !== next) return;
    channel = null;
    // Its relays were for that core's connection.
    lanRelays.setMachines([]);
    lanRelays.closeAll();
  });
}

/** The app cannot go on: say why, as when the server does not start, and quit. */
function fatal(title: string, detail: string): void {
  if (quitting) return;
  dialog.showErrorBox(title, detail);
  app.exit(1);
}

/**
 * The server's LAN connections to paired machines, and its Local Network check, made here (ACH-89):
 * macOS grants Local Network to this app (com.agentscode.app), not to the PodCode Helper the
 * server runs in. Only the server this app started can ask: through podcode-core, with the user's key.
 */
const localNetwork = new LocalNetworkCheck();
// The main window's renderer errors (ACH-201): logged to renderer-errors.log in the user data dir; the
// current page's last uncaught one goes to the server, whose /api/health reports it to the restart verifier.
const rendererErrors = new RendererErrorLog({
  file: path.join(app.getPath('userData'), 'renderer-errors.log'),
  onChange: error => postRendererError(error),
});
function postRendererError(error: unknown): void {
  channel?.notify({ type: RENDERER_ERROR_MESSAGE, error } as Payload);
}
const lanRelays = new LanRelays({ probe: fresh => localNetwork.check(fresh) });
let window: BrowserWindow | null = null;
/**
 * podcode:// pairing links opened from outside (ACH-90): checked, held until the window's page is
 * ready, then handed to it over the preload bridge. Never logged: a link carries a pairing code.
 */
const pairingLinks = new PairingLinks();
/** The SuperAgent's floating quick composer, made once the app is ready. */
let quick: QuickWindow | null = null;
let ready = false;
let quitting = false;
/** Web contents with a diagram or image viewer open (viewer:zoom-keys). */
const zoomKeys = new ZoomKeyCapture();
const recentOutput: string[] = [];
/** Resolves whoever waits in stopServer() once the bundled server has exited. */
const serverStopped: Array<() => void> = [];
/** The integrated browser's tabs, and the line the server's agent tools reach them by. */
const browser = new BrowserHost({ appPort: PORT, window: () => window });
const bridge = new BrowserBridge(browser, PORT);

/** Finder starts apps with a bare PATH; agents need the user's own to find node, git, claude and codex. */
function useLoginShellPath(): void {
  try {
    const output = execFileSync(process.env.SHELL || '/bin/zsh', ['-ilc', 'printf "__PATH__%s__PATH__" "$PATH"'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const found = output.match(/__PATH__(.*)__PATH__/)?.[1];
    if (found) process.env.PATH = found;
  } catch {
    // keep the default PATH; server/config.ts also checks the usual install locations
  }
}

/** True when a PodCode server already answers on the port. */
async function serverAnswers(): Promise<boolean> {
  try {
    // /api/health needs no key; a server from before it (404) still answers /api/state.
    const res = await fetch(`${ORIGIN}/api/health`, { signal: AbortSignal.timeout(1500) });
    if (res.ok) return ((await res.json()) as { ok?: unknown }).ok === true;
    if (res.status !== 404) return false;
    const old = await fetch(`${ORIGIN}/api/state`, { signal: AbortSignal.timeout(1500) });
    if (!old.ok) return false;
    const state = (await old.json()) as { agents?: unknown };
    return Array.isArray(state.agents);
  } catch {
    return false;
  }
}

function markReady(): void {
  if (ready) return;
  ready = true;
  showWindow();
  // Its page needs the server, which answers now.
  quick?.prepare();
}

/**
 * The user's key to the server's API (server/userAuth.ts), added to every request the app's own
 * windows make to it: pages, fetches, images and the sockets. In main only: the page's scripts,
 * the disk and the agents' env never hold it. PodCode's browser tabs use their own session
 * (electron/browser.ts), so a page an agent opens there never gets it.
 */
function useUserKey(token: string): void {
  userKey = token;
  // A core started again made a new key: the server takes it too (ACH-397).
  tellServer();
  const hosts = ['127.0.0.1', 'localhost'];
  const urls = hosts.flatMap(host => [`http://${host}:${PORT}/*`, `ws://${host}:${PORT}/*`]);
  session.defaultSession.webRequest.onBeforeSendHeaders({ urls }, (details, callback) => {
    callback({ requestHeaders: { ...details.requestHeaders, [USER_HEADER]: token } });
  });
}

/** The server's stdin line (ACH-397): the user's key the core made, the browser bridge's token, and the core's relay key (ACH-421). */
function tellServer(): void {
  if (!server || !userKey || !relayKey) return;
  try { server.stdin?.write(`${JSON.stringify({ userKey, bridgeToken, relayKey })}\n`); } catch { /* the server has exited */ }
}

function startServer(): void {
  // A plain child, not a utility process (ACH-397): the key goes over its stdin, which a utility
  // process cannot have. Only an inherited pipe can carry it: the agents run as the same user, so
  // they could read it from the environment, from a file, or race a loopback registration for it.
  server = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'server', 'index.js')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    // The server runs agents' comms tools with this binary, as plain Node (server/config.ts).
    // Without the restart and install scripts' path overrides (server/envHygiene.ts), whatever started the app.
    env: {
      ...withoutScriptOverrides(process.env), PODCODE_NODE: process.execPath, ELECTRON_RUN_AS_NODE: '1', [DESKTOP_STDIN_ENV]: '1',
      // Behind the Rust front door (ACH-258): its own port, while every URL it hands out uses PORT.
      ...(upstreamPort ? { PORT: String(upstreamPort), PODCODE_PUBLIC_PORT: String(PORT) } : {}),
    },
  });
  for (const [stream, sink] of [[server.stdout, process.stdout], [server.stderr, process.stderr]] as const) {
    stream?.on('data', (chunk: Buffer) => {
      sink.write(chunk);
      const text = chunk.toString();
      recentOutput.push(text);
      if (recentOutput.length > 40) recentOutput.shift();
      if (text.includes(READY_LINE)) markReady();
    });
  }
  server.stdin?.on('error', () => {});
  server.on('exit', code => onServerExit(code ?? 1));
  tellServer();
  bridge.useSocket(bridgeToken);
  // In case the ready line is missed, ask the server itself.
  const started = Date.now();
  const poll = setInterval(() => {
    if (ready || !server) return clearInterval(poll);
    if (Date.now() - started > START_TIMEOUT_MS) {
      clearInterval(poll);
      dialog.showErrorBox('PodCode could not start', `The server did not answer on port ${PORT} within a minute.`);
      app.exit(1);
      return;
    }
    void serverAnswers().then(up => { if (up) markReady(); });
  }, 500);
}

/**
 * R13c (ACH-447): podcode-core alone is PodCode. It listens once main took its key, and answers
 * /api/health itself, so the window opens on that. There is no stdin line to give. The browser
 * bridge's socket is the core's, with the token main handed it with its acknowledgement of the
 * keys (ACH-476), so the agents' browser tools work as with a server.
 */
function startCoreAlone(): void {
  const started = Date.now();
  const check = () => {
    if (ready || quitting) return clearInterval(poll);
    if (Date.now() - started > START_TIMEOUT_MS) {
      clearInterval(poll);
      fatal('PodCode could not start', `podcode-core did not answer on port ${PORT} within a minute.`);
      return;
    }
    void serverAnswers().then(up => { if (up) markReady(); });
  };
  const poll = setInterval(check, 500);
  check();
  bridge.useSocket(bridgeToken);
}

/** podcode-core, then the server behind it (ACH-397); the app cannot start without the core. */
async function startPodCode(): Promise<void> {
  try {
    await startCore();
  } catch (err) {
    const tail = recentOutput.join('').trim().split('\n').slice(-8).join('\n');
    fatal('PodCode could not start', `podcode-core, the front door, did not start: ${(err as Error).message}${tail ? `\n\n${tail}` : ''}`);
    return;
  }
  if (withServer) startServer();
  else startCoreAlone();
}

/**
 * While the window shows a server this app did not start (say `npm run dev`), keep an eye on it:
 * if it stops answering for a few seconds, start the bundled one in its place. The page
 * reconnects on its own. A short gap, like `node --watch` restarting, is not enough.
 */
function watchAttachedServer(): void {
  let misses = 0;
  const timer = setInterval(() => {
    if (server || quitting) return clearInterval(timer);
    void serverAnswers().then(up => {
      misses = up ? 0 : misses + 1;
      if (misses >= 3 && !server && !quitting) {
        clearInterval(timer);
        void startPodCode();
      }
    });
  }, 2000);
}

/**
 * Stops the bundled server, which stops every agent first (SIGTERM runs manager.shutdown() in
 * server/index.ts). Resolves once it has exited, or after the grace period. With no TypeScript server
 * (R13c) it stops podcode-core instead, which runs the agents then.
 */
function stopServer(): Promise<void> {
  if (!server) return withServer ? Promise.resolve() : stopCoreAlone();
  quitting = true;
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      server = null;
      resolve();
    }, SHUTDOWN_GRACE_MS);
    serverStopped.push(() => {
      clearTimeout(timer);
      resolve();
    });
    server?.kill();
  });
}

/**
 * R13c (ACH-447): with no TypeScript server, podcode-core runs the agents. Its channel's end stops
 * them and saves state.json, and the core exits and frees rust-core.lock, so a restart's relaunch
 * finds the data dir free. TERM after half the grace period, KILL after all of it. Nothing starts it
 * again meanwhile (quitting); the core stays set until it has gone, so a second quit waits for it.
 */
async function stopCoreAlone(): Promise<void> {
  const running = core;
  if (!running) return;
  quitting = true;
  await running.stop(SHUTDOWN_GRACE_MS / 2);
  if (core === running) core = null;
}

function onServerExit(code: number): void {
  server = null;
  lanRelays.setMachines([]);
  lanRelays.closeAll();
  if (quitting) {
    for (const done of serverStopped.splice(0)) done();
    return;
  }
  void serverAnswers().then(up => {
    // Another PodCode server took the port first (it came back while ours started).
    if (up) {
      void useRunningServer();
      return;
    }
    const tail = recentOutput.join('').trim().split('\n').slice(-8).join('\n');
    dialog.showErrorBox(
      ready ? 'PodCode stopped' : 'PodCode could not start',
      `The PodCode server exited with code ${code}.${tail ? `\n\n${tail}` : ''}`,
    );
    app.exit(1);
  });
}

/**
 * A server this app did not start answers on the port. It never hands its key to this window
 * (server/userAuth.ts), so the window would show nothing. One left from before a restart is
 * usually stopping: give it ten seconds to free the port, then start ours. Still there: say so,
 * and let the user quit (the default) or open anyway, say for \`npm run dev\` (Rhea M2).
 */
async function useRunningServer(): Promise<void> {
  for (let i = 0; i < 20; i++) {
    await new Promise(resolve => setTimeout(resolve, 500));
    if (!(await serverAnswers())) {
      void startPodCode();
      return;
    }
  }
  const { response } = await dialog.showMessageBox({
    type: 'warning',
    message: 'Another PodCode server is running',
    detail: `Something else answers on port ${PORT} (npm run dev, say). This window cannot sign in to it, so it would show nothing. Quit that server and open PodCode again.`,
    buttons: ['Quit PodCode', 'Open anyway'],
    defaultId: 0,
    cancelId: 0,
  });
  if (response === 0) {
    app.exit(0);
    return;
  }
  markReady();
  bridge.useSocket();
  watchAttachedServer();
}

/** About PodCode: Settings > About in the window (version, build, updates), else the native panel. */
function showAbout(): void {
  if (!window || window.isDestroyed()) {
    app.showAboutPanel();
    return;
  }
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
  window.webContents.send('updates:about');
}

/**
 * The app menu: the standard Edit, View and Window commands. Close Window moves to Shift+Cmd+W
 * so Cmd+W reaches the page, where it closes the current tab (web/shortcuts.ts) as in MonoCode.
 */
function setMenu(): void {
  const template: MenuItemConstructorOptions[] = [
    ...(process.platform === 'darwin'
      ? [
          {
            label: app.name,
            submenu: [
              { label: `About ${app.name}`, click: showAbout },
              { label: 'Check for Updates…', click: () => void checkForUpdates(true) },
              { type: 'separator' },
              { role: 'services' },
              { type: 'separator' },
              { role: 'hide' },
              { role: 'hideOthers' },
              { role: 'unhide' },
              { type: 'separator' },
              { role: 'quit' },
            ],
          } as MenuItemConstructorOptions,
        ]
      : []),
    { label: 'File', submenu: [{ label: 'Close Window', accelerator: 'CmdOrCtrl+Shift+W', role: 'close' }] },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    { label: 'Window', submenu: [{ role: 'minimize' }, { role: 'zoom' }, { type: 'separator' }, { role: 'front' }] },
    {
      role: 'help',
      submenu: [
        ...(process.platform === 'darwin'
          ? []
          : [{ label: 'Check for Updates…', click: () => void checkForUpdates(true) }, { type: 'separator' } as MenuItemConstructorOptions]),
        ...(process.platform === 'darwin' ? [] : [{ label: `About ${app.name}`, click: showAbout }]),
        { label: `Release Notes (v${app.getVersion()})`, click: () => void shell.openExternal(`https://github.com/akashsokik/agentscode/releases/tag/v${app.getVersion()}`) },
        { label: 'All Releases', click: () => void shell.openExternal('https://github.com/akashsokik/agentscode/releases') },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/**
 * Seal or open a paired machine's device token for the server (ACH-88, server/machineSecrets.ts)
 * with safeStorage, whose key macOS keeps in the Keychain under this app's signature. Only the
 * server this app started can ask (through podcode-core, with the user's key); a token is at most a few hundred bytes.
 */
function answerSecret(request: Partial<SecretRequest>, send: (answer: SecretReply) => void): void {
  if (typeof request.id !== 'string' || typeof request.data !== 'string' || request.data.length > 4096) return;
  const reply = (ok: boolean, data?: string) => {
    const answer: SecretReply = { type: SECRET_MESSAGE, id: request.id!, ok, ...(data === undefined ? {} : { data }) };
    send(answer);
  };
  try {
    if (!app.isReady() || !safeStorage.isEncryptionAvailable()) return reply(false);
    if (request.op === 'seal') return reply(true, safeStorage.encryptString(request.data).toString('base64'));
    if (request.op === 'open') return reply(true, safeStorage.decryptString(Buffer.from(request.data, 'base64')));
    reply(false);
  } catch {
    reply(false);
  }
}

function openLink(url: string, external: boolean): void {
  if (!/^https?:/i.test(url)) return;
  if (!external && isLocalUrl(url) && new URL(url).origin !== ORIGIN && window) {
    window.webContents.send('browser:event', { type: 'open-url', url });
    return;
  }
  void shell.openExternal(url);
}

function isRect(value: unknown): value is Rect {
  const r = value as Rect | null;
  return Boolean(r) && [r!.x, r!.y, r!.width, r!.height].every(n => typeof n === 'number' && Number.isFinite(n));
}

/** The bridge behind window.podcodeDesktop.browser (web/browser.ts). Only the PodCode page may call it. */
function registerBrowserIpc(): void {
  ipcMain.handle('browser:call', async (event, op: unknown, raw: unknown) => {
    if (!window || event.sender !== window.webContents || !fromApp(event)) throw new Error('Not allowed.');
    const args = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const id = typeof args.id === 'string' ? args.id : '';
    try {
      switch (op) {
        case 'create': return browser.state(browser.create(id, typeof args.url === 'string' ? args.url : ''));
        case 'show': if (isRect(args.rect)) browser.show(id, args.rect); return null;
        case 'hide': browser.hide(id); return null;
        case 'navigate': browser.navigate(id, String(args.url ?? '')); return null;
        case 'back': case 'forward': case 'reload': case 'stop': browser.history(id, op); return null;
        case 'devtools': browser.devtools(id); return null;
        case 'external': browser.openExternal(id); return null;
        case 'capture': return await browser.capture(id);
        case 'destroy': browser.destroy(id); return null;
        case 'pause': browser.setPaused(id, args.paused === true); return null;
        case 'sync': return browser.sync(Array.isArray(args.ids) ? args.ids.filter((x): x is string => typeof x === 'string') : []);
        case 'list': return browser.list();
        default: throw new BrowserError('Unknown browser call.');
      }
    } catch (err) {
      // The page shows these; other errors are bugs and keep their stack in the main log.
      if (err instanceof BrowserError) return { error: err.message };
      throw err;
    }
  });
}

function showWindow(): void {
  if (!ready) return;
  if (window) {
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    return;
  }
  window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 600,
    title: 'PodCode',
    // The dark theme's base colour (web/styles.css), so the window never flashes white.
    backgroundColor: '#171717',
    // MonoCode's window: no title bar, the traffic lights inside the left column's 40px header.
    // The page leaves room for them and drags the window by its headers (the `desktop` variant).
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hidden' as const, trafficLightPosition: { x: 16, y: 13 } } : {}),
    show: false,
    // window.podcodeDesktop: the update row and the integrated browser's controls
    // (electron/preload.cts). Browser tabs never get a preload.
    webPreferences: { preload: path.join(import.meta.dirname, 'preload.cjs') },
  });
  const opened = window;
  browser.attachWindow(opened);
  // Browser tabs outlive the window (agents keep using theirs while it is closed on macOS).
  opened.on('close', () => browser.detachWindow(opened));
  window.once('ready-to-show', () => window?.show());
  window.on('closed', () => {
    window = null;
    pairingLinks.detach();
  });
  // A localhost link (a dev server an agent mentions) opens in a browser tab beside; anything
  // else, and a Cmd-clicked localhost link, opens in the user's browser.
  window.webContents.setWindowOpenHandler(({ url, disposition }) => {
    openLink(url, disposition === 'background-tab');
    return { action: 'deny' };
  });
  // While a viewer is open, Cmd+Plus, Cmd+Minus and Cmd+0 skip the View menu's app zoom and reach
  // the page; every other menu shortcut works as usual (Electron's documented per-key pattern).
  const contents = window.webContents;
  contents.on('before-input-event', (_event, input) => {
    contents.setIgnoreMenuShortcuts(zoomKeys.menuSkips(contents.id, input, process.platform === 'darwin'));
  });
  // The capture never outlives the page: a reload or navigation (the stale-page reload, Cmd+R), a
  // crashed renderer, or a closed window ends it even when the viewer had no chance to say so.
  contents.on('did-navigate', () => zoomKeys.pageGone(contents.id));
  // Its renderer errors (ACH-201). Every console error is logged; an uncaught one, or a renderer that
  // ended, is the page's error for /api/health until the main frame loads a page again.
  contents.on('console-message', event => rendererErrors.console(event.level, event.message, event.sourceId, event.lineNumber));
  contents.on('render-process-gone', (_event, details) => rendererErrors.gone(details.reason, details.exitCode));
  contents.on('did-navigate', (_event, url) => rendererErrors.navigated(url));
  contents.on('render-process-gone', () => zoomKeys.pageGone(contents.id));
  contents.on('destroyed', () => zoomKeys.pageGone(contents.id));
  // Pairing links reach the page once it (and the preload listening for them) has loaded; a reload
  // holds them until it is done.
  contents.on('did-start-loading', () => pairingLinks.detach());
  contents.on('did-finish-load', () => pairingLinks.attach(link => {
    if (!contents.isDestroyed()) contents.send('pairing:link', link);
  }));
  window.webContents.on('will-navigate', (event) => {
    if (new URL(event.url).origin === ORIGIN) return;
    event.preventDefault();
    openLink(event.url, false);
  });
  // Right-click: the usual edit commands in a text field, Copy on selected text. Paste runs the
  // page's own paste handling, so an image on the clipboard attaches in the composer.
  window.webContents.on('context-menu', (_event, params) => {
    const flags = params.editFlags;
    const items: MenuItemConstructorOptions[] = params.isEditable
      ? [
          { role: 'cut', enabled: flags.canCut },
          { role: 'copy', enabled: flags.canCopy },
          // Left enabled: Chromium reports no paste for a clipboard that holds only an image.
          { role: 'paste' },
          { type: 'separator' },
          { role: 'selectAll', enabled: flags.canSelectAll },
        ]
      : params.selectionText.trim()
        ? [{ role: 'copy' }]
        : [];
    if (items.length && window) Menu.buildFromTemplate(items).popup({ window });
  });
  void window.loadURL(ORIGIN);
}

/** Only the PodCode page itself may use the desktop bridge. */
function fromApp(event: IpcMainInvokeEvent | IpcMainEvent): boolean {
  try {
    return new URL(event.senderFrame?.url ?? '').origin === ORIGIN;
  } catch {
    return false;
  }
}

/** The bridge behind window.podcodeDesktop.updates (electron/preload.cts). */
function serveUpdates(): void {
  // An open viewer (web/ui/ZoomViewer.tsx) takes Cmd+Plus, Cmd+Minus and Cmd+0 from the View menu.
  ipcMain.on('viewer:zoom-keys', (event, on: unknown) => {
    if (!fromApp(event)) return;
    zoomKeys.set(event.sender.id, on === true);
  });
  ipcMain.handle('updates:get', event => (fromApp(event) ? updateSnapshot() : null));
  // ACH-88 / ACH-D124: System Settings > Privacy & Security > Local Network, for the Machines page.
  ipcMain.handle('system:local-network-settings', async event => {
    if (!fromApp(event) || process.platform !== 'darwin') return false;
    await shell.openExternal(LOCAL_NETWORK_SETTINGS_URL);
    return true;
  });
  ipcMain.handle('updates:install', event => (fromApp(event) ? installUpdate() : undefined));
  ipcMain.handle('updates:check', event => (fromApp(event) ? checkForUpdates(true) : undefined));
  onUpdateChange(snapshot => window?.webContents.send('updates:changed', snapshot));
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // A pairing link opened while PodCode runs: macOS sends open-url (registered before ready, so a
  // launch by the link is caught too); Windows and Linux start a second instance with it in argv.
  app.on('open-url', (event, url) => {
    event.preventDefault();
    if (pairingLinks.receive(url)) showWindow();
  });
  app.on('second-instance', (_event, argv) => {
    const link = pairingLinkFromArgv(argv);
    if (link) pairingLinks.receive(link);
    showWindow();
  });
  app.on('activate', showWindow);
  app.on('window-all-closed', () => {
    // On macOS the agents keep working with the window closed, like other Mac apps.
    if (process.platform !== 'darwin') app.quit();
  });
  app.on('will-quit', stopSuperBridge);
  // The sidecar also exits by itself when this process ends (its stdin pipe closes).
  app.on('will-quit', () => { quitting = true; const running = core; core = null; void running?.stop(); });
  app.on('before-quit', (event) => {
    // Nothing of ours runs the agents: no server, and no core alone (R13c) either.
    if (!server && (withServer || !core)) {
      // The quit goes through, and Electron closes the windows next. Close the browser tabs
      // first, or the window's close parks them in a new holder window and the quit never ends.
      browser.shutdown();
      return;
    }
    event.preventDefault();
    if (quitting) return;
    // Stop the agents, then quit again. The second quit goes through normally (no server left, or
    // no core alone), so the quit events fire and a downloaded update installs on the way out.
    void stopServer().then(() => app.quit());
  });
  // Installing an update closes the windows before before-quit fires. The holder is macOS only.
  if (process.platform === 'darwin') nativeUpdater.on('before-quit-for-update', () => browser.shutdown());
  void app.whenReady().then(async () => {
    // podcode:// opens PodCode (ACH-90). The bundle declares the scheme (package.json build.protocols);
    // only the packaged app claims it, so running from source never takes it over.
    if (app.isPackaged) app.setAsDefaultProtocolClient('podcode');
    const launchLink = pairingLinkFromArgv(process.argv);
    if (launchLink) pairingLinks.receive(launchLink);
    setMenu();
    serveUpdates();
    if (app.isPackaged) useLoginShellPath();
    // A packaged app gets its icon from the bundle; running from source would show Electron's.
    else app.dock?.setIcon(path.join(app.getAppPath(), 'build', 'icon.png'));
    registerBrowserIpc();
    // The SuperAgent's menu bar item and system-wide quick bar shortcut.
    quick = new QuickWindow({ url: `${ORIGIN}/quick.html`, preload: path.join(import.meta.dirname, 'preload.cjs') });
    startSuperBridge({ window: () => window, show: showWindow, fromApp, quick });
    // app_screenshot: the window as the user sees it, never focused or raised for it.
    bridge.onAppShot(args => captureApp({ main: () => window, quick: () => quick?.visible() ?? null }, args));
    if (await serverAnswers()) void useRunningServer();
    else await startPodCode();
    void startUpdater({ window: () => window, stopServer });
  });
}
