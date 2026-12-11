// First: move the data folder to ~/.podcode if this is the first PodCode start (server/boot.ts).
import './boot.ts';
import { launchRestartWorker } from './restartSlot.ts';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, DEV_WEB_PORT, DIST_DIR, HOST, IN_DESKTOP_APP, PORT, PUBLIC_PORT, detectEngine } from './config.ts';
import { handPushGuardToRust } from './pushGuard.ts';
import { handProcessToRust, processInRust, restartSlotInRust } from './processCore.ts';
import { familyInRust, readRustSwitches } from './rustSwitches.ts';
import { takeContract } from './contract.ts';
import { writeBridgeToken } from './browserBridge.ts';
import { coreRelayPort, DESKTOP_STDIN_ENV, desktopMode, readDesktopLines } from './desktopChannel.ts';
import { createServer } from './app.ts';
import { readBuildInfo } from './buildStamp.ts';
import { Hub } from './hub.ts';
import { RemoteAccess } from './remoteAccess.ts';
import { MachineStore, plainSealer } from './machineStore.ts';
import type { RendererError } from '../shared/rendererErrors.ts';
import { parentPortSealer } from './machineSecrets.ts';
import { Machines } from './machines.ts';
import { linkMachines } from './pairedMail.ts';
import { contractMachinesDial, RustMachines } from './rustMachines.ts';
import { parentPortLan } from './lanClient.ts';
import { RemoteControl } from './remoteControl.ts';
import { createInternalRemote, createRemoteServer } from './remoteServer.ts';
import { AgentManager } from './manager.ts';
import { Store } from './store.ts';
import { Terminals } from './terminals.ts';
import { coreIsRust, coreOwnership, enterCoreRustMode, guardCoreWrites } from './coreMode.ts';
import { callCore, coreMail } from './coreClient.ts';
import { rustReads as rustCoreReads } from './coreReads.ts';
import { UsageTracker } from './usage.ts';
import { EngineUsageBoard } from './engineUsage.ts';
import { ALL_ENGINES } from '../shared/types.ts';
import { UserKey } from './userAuth.ts';
import { StallWatchdog, keepServerOutput } from './stallLog.ts';

// Contract mode (server/contract.ts, ACH-256): a fixed user key, a clock tests move and /__contract
// routes, for the contract tests only; read and removed from the environment here, before any child starts.
const contract = takeContract(process.env, { desktop: IN_DESKTOP_APP, source: import.meta.filename });

// The server's own output into <dataDir>/logs/server.log (the installed app drops it), and a line in
// logs/stalls.log for every event-loop stall, naming what was running (ACH-230).
const LOGS_DIR = path.join(DATA_DIR, 'logs');
keepServerOutput(LOGS_DIR);
const watchdog = new StallWatchdog({ dir: LOGS_DIR }).start();

// Antigravity's CLI is `agy` (ACH-144).
const [claude, codex, orcacode, antigravity] = await Promise.all([detectEngine('claude'), detectEngine('codex'), detectEngine('orcacode'), detectEngine('agy')]);
// "core": "rust" (ACH-355, R11-12): rust.json, or a running podcode-core's lock, gives the core files to
// the Rust core. Decided before the Store reads them: this server then reads them and never writes them.
// Behind podcode-core (PODCODE_PUBLIC_PORT), the core is Rust's unless rust.json says "ts" (ACH-350).
const behindFrontDoor = PUBLIC_PORT !== PORT;
const ownership = coreOwnership(DATA_DIR, undefined, behindFrontDoor);
if (ownership.rust) {
  enterCoreRustMode(DATA_DIR);
  guardCoreWrites();
  console.log(`[core] "core": "rust" (${ownership.why}): the Rust core owns state.json, super.json, issues.json and the agents; this server only reads them`);
} else if (/stale/.test(ownership.why)) {
  console.log(`[core] "core": "ts": ${ownership.why}`);
}
// The user's key to the API (server/userAuth.ts). Under the desktop app (ACH-397) podcode-core makes
// it and main passes it on over this server's stdin with the browser bridge's token
// (server/desktopChannel.ts); nothing here starts before that line, and stdin's end is main gone.
// Never a file or the agents' env. Without the desktop app, a one-time sign-in link instead.
// With it, the core's relay key (ACH-421), which the core's desktop relay asks this server for.
let relayKey = '';
const desktop = desktopMode()
  ? await readDesktopLines(process.stdin, line => { userKey.replace(line.userKey); relayKey = line.relayKey; }, () => void shutdown())
  : null;
delete process.env[DESKTOP_STDIN_ENV];
const userKey = new UserKey(contract?.key ?? desktop?.userKey);
if (desktop) relayKey = desktop.relayKey;
// rust.json's front door and "process" family on Rust, or the core on Rust (every family then,
// ACH-381): podcode-core owns the push guard (ACH-268), asked at the public port with the user's key
// (main gives the core the same key). Before the manager installs it. It runs run_check's commands
// then too (ACH-310): the manager keeps the tool's entry point and asks the core.
const switches = readRustSwitches(DATA_DIR, { frontDoor: behindFrontDoor });
if (familyInRust(switches, 'process', behindFrontDoor)) {
  const core = { url: `http://127.0.0.1:${PUBLIC_PORT}`, key: userKey.token };
  handPushGuardToRust(core);
  handProcessToRust(core);
}
const store = new Store();
store.load();
const hub = new Hub();
// Contract runs may shorten the idle close (PODCODE_CONTRACT_IDLE_MS), so a test sees it (ACH-416).
const contractIdleMs = contract ? Number(process.env.PODCODE_CONTRACT_IDLE_MS) : NaN;
const manager = new AgentManager(store, hub, { claude, codex, orcacode, antigravity }, contract ? { claimClock: contract.clock.now, clock: contract.clock.now, ...(contractIdleMs > 0 ? { idleProcessMs: contractIdleMs } : {}) } : {});
manager.init();
void manager.refreshModels(); // fills in the model pickers a few seconds after start

// The desktop app's browser connects at /browser-bridge with this token: the one main gave over
// stdin, or else (`npm run dev`) one written to the data folder for main to read.
const bridgeToken = desktop?.bridgeToken ?? writeBridgeToken(DATA_DIR);

/** The desktop window's current page's last uncaught renderer error (ACH-201), from podcode-core; null when none, or no desktop app. */
let rendererError: RendererError | null = null;

const terminals = new Terminals(id => manager.project(id));
// One reader of the engines' subscription usage for this Mac's windows and its paired devices
// (ACH-97), so a device never makes it read the engines' logins a second time.
// A contract run never reads the user's engine logins: its readers ask only the run's stand-ins (ACH-304).
// With rust.json giving "usage" to Rust behind podcode-core's front door, the reads happen there and
// this tracker keeps the state; when Rust does not answer, this process reads (ACH-304). `switches`
// is rust.json as read above, for the push guard (ACH-268).
// familyInRust: under "core": "rust" every family is Rust's, usage included (ACH-387).
const rustReads = familyInRust(switches, 'usage', behindFrontDoor) ? { base: `http://127.0.0.1:${PUBLIC_PORT}`, key: () => userKey.token } : undefined;
const usage = new UsageTracker(() => manager.engineInfo(), undefined, { ...(contract ? { contract: true, ...contract.usage } : {}), ...(rustReads ? { rust: rustReads } : {}) });
// A turn that runs into its plan's limit (agy's quota line, ACH-169) shows it in the footer at once.
manager.engineLimitNoted = (engine, window) => usage.noteLimit(engine, window);
// take_action restart arms the restart slot's detached worker (ACH-215); only the real server does.
// With the "process" family on Rust, podcode-core launches the worker (ACH-408); never here as well.
// ACH-456: a contract fixture may look like PodCode source; it must never launch a real updater.
manager.restartSlotStart = contract ? null : processInRust() ? restartSlotInRust : launchRestartWorker;
// The update row's local update compares this build with the release it was offered (ACH-239).
manager.buildInfo = () => readBuildInfo(contract?.assets?.dist ?? DIST_DIR);
// Remote access (ACH-85): a second listener on a private-network address for paired devices, off
// by default and turned on in Settings. It never prints a pairing code or token.
const remoteAccess = new RemoteAccess(store.dataDir);
// ACH-373: with rust.json's "remote" family on Rust, podcode-core owns the LAN listener, pairing and
// remote.json; this server only answers what it forwards, at INTERNAL_REMOTE_PREFIX, and never binds,
// pairs, revokes or writes remote.json itself (not even a damaged one set aside at load). It decides
// as family.rs enabled() does: under core=rust every family is the core's, remote access too. Off by
// default: then nothing here changes.
const remoteInRust = familyInRust(switches, 'remote', behindFrontDoor);
if (!remoteInRust) remoteAccess.load();
// In the desktop app, LAN connections to paired machines and the Local Network check run in its main
// process (ACH-89, electron/lanRelay.ts): macOS grants Local Network to PodCode, not to the PodCode
// Helper this server runs in. Without the app, both stay in this process.
// LAN relays and sealing ask the desktop app through podcode-core's channel (ACH-397), as they asked over parentPort.
const relay = desktop ? coreRelayPort({ base: `http://127.0.0.1:${PUBLIC_PORT}`, key: () => userKey.token, relayKey: () => relayKey }) : null;
const lan = relay ? parentPortLan(relay) : null;
// Under "core": "rust" paired mail goes to the Rust core behind the front door (ACH-355, server/coreClient.ts).
const core = coreIsRust(DATA_DIR) ? coreMail({ base: `http://127.0.0.1:${PUBLIC_PORT}`, key: () => userKey.token }) : undefined;
// ...and the core state this server reads (agents, projects, issues, mail) is read through the core too (ACH-365).
if (coreIsRust(DATA_DIR)) manager.useCoreReads(rustCoreReads({ base: `http://127.0.0.1:${PUBLIC_PORT}`, key: () => userKey.token }));
// ...and Work's merge records go to the core, which closes the issues they name (ACH-386).
if (coreIsRust(DATA_DIR)) manager.useCoreMerges((project, records) => callCore({ base: `http://127.0.0.1:${PUBLIC_PORT}`, key: () => userKey.token }, 'POST', '/api/core/issue-merges', { projectId: project.id, records }));
// The build this server reports to devices: the page it serves (a contract run's own dist, as at
// manager.buildInfo above and the app's distDir below; ACH-471).
const remoteDist = contract?.assets?.dist ?? DIST_DIR;
const internalRemote = remoteInRust ? createInternalRemote({ manager, hub, terminals, access: remoteAccess, distDir: remoteDist, usage, ...(core ? { core } : {}) }, { auth: userKey, dataDir: store.dataDir }) : undefined;
const remote = new RemoteControl(remoteAccess, binding => createRemoteServer({ manager, hub, terminals, access: remoteAccess, distDir: remoteDist, usage, ...(core ? { core } : {}) }, binding), undefined, lan ? { check: (fresh = false) => lan.probe(fresh) } : undefined);
// Paired machines (ACH-88): other Macs whose agents appear here. Their tokens are sealed with the
// desktop app's safeStorage when the app started this server, else kept in a 0600 file.
// ACH-376: with the front door and the "remote" family on Rust and the core here, podcode-core holds
// the machines (families/machines.rs). This server then keeps no Machines, only what the manager reads
// of them (RustMachines) and the bridge to the desktop app's safeStorage and LAN relays.
// Remote access's own condition (rustSwitches.ts familyInRust(switches, 'remote', …): the front door,
// front=rust and the family, which "core": "rust" counts as on). Under "core": "rust" too podcode-core
// holds them, and their mail goes to and from its Mailbox in process (ACH-389).
const machinesInRust = remoteInRust;
const sealer = relay ? parentPortSealer(relay) : plainSealer;
const rustMachines = machinesInRust ? new RustMachines({ base: `http://127.0.0.1:${PUBLIC_PORT}`, key: () => userKey.token }) : undefined;
// A contract run only: a mini on loopback stands in for a paired machine's address (ACH-376).
const contractDial = contract ? contractMachinesDial(process.env.PODCODE_CONTRACT_MACHINES_DIAL) : undefined;
let ownMachines: Machines | undefined;
if (!rustMachines) {
  const machineStore = new MachineStore(store.dataDir, sealer);
  machineStore.load();
  ownMachines = new Machines({
    store: machineStore,
    hub,
    local: { snapshot: () => manager.snapshot(), terminals: () => terminals.list(), busy: ids => terminals.busy(ids) },
    localNetwork: async () => (await remote.localNetwork.check()).state,
    ...(lan ? { route: lan } : {}),
    ...(contractDial ? { dial: contractDial } : {}),
  });
}
// What the manager uses of them: this server's own Machines, or podcode-core's through RustMachines.
const machines = rustMachines ?? ownMachines!;
// A paired Mac's agents can be mentioned here (ACH-98), and messaged by this Mac's agents (ACH-112).
linkMachines(manager, machines, core);
// Agents see every engine's usage here and on paired machines (ACH-203, ACH-D185): engine_usage and
// list_agents, from the footer's own cached reads; never a poll of their own.
manager.engineUsage = new EngineUsageBoard({
  installed: () => ALL_ENGINES.filter(engine => manager.engineInfo()[engine]?.available),
  hasReader: engine => usage.has(engine),
  read: engine => usage.usage(engine),
  cached: engine => usage.cached(engine),
  paired: () => machines.usageMachines(),
  readPaired: (machineId, engine) => machines.usage(machineId, engine),
});
const server = createServer(manager, hub, {
  distDir: contract?.assets?.dist ?? DIST_DIR, terminals, usage, bridgeToken, auth: userKey, ...(remoteInRust ? { internalRemote } : { remote }), ...(ownMachines ? { machines: ownMachines } : {}), ...(rustMachines ? { rustMachines: { machines: rustMachines, sealer, lan } } : {}), rendererError: () => rendererError, onRendererError: error => {
    rendererError = error;
    if (error) console.error(`[renderer] ${error.kind === 'gone' ? error.message : `uncaught: ${error.message}${error.source ? ` (${error.source})` : ''}`}`);
  },
  assetRoots: contract?.assets,
  ...(contract ? { contract: { clock: contract.clock, tick: () => manager.superTick(), idle: () => manager.idle(), pending: () => manager.pendingWork() } } : {}),
});

server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is busy. Is PodCode already running? Set PORT=... to use another port.`);
    process.exit(1);
  }
  throw err;
});

server.listen(PORT, HOST, () => {
  const engines = [
    `Claude Code ${claude.available ? `v${claude.version}` : 'not found'}`,
    `Codex ${codex.available ? `v${codex.version}` : 'not found'}`,
    `OrcaCode ${orcacode.available ? `v${orcacode.version}` : 'not found'}`,
    `Antigravity ${antigravity.available ? `v${antigravity.version}` : 'not found'}`,
  ].join(', ');
  // The address clients use: the front door's when it runs (ACH-258). Electron waits for this line.
  console.log(`PodCode is open at http://localhost:${PUBLIC_PORT}  (${engines})${PUBLIC_PORT === PORT ? '' : `, served on internal port ${PORT}`}`);
  if (contract) console.log('[contract] contract mode: fixed user key, /__contract routes, usage read from stand-ins only.');
  if (!remoteInRust) void remote.start();
  ownMachines?.start();
  // Under core=rust podcode-core holds the browser sign-in and prints the link itself (ACH-454).
  if (!desktop && !coreIsRust(DATA_DIR)) {
    // No desktop app to hold the key: a browser signs in with a one-time link only this terminal
    // shows; each use prints the next. Browser sessions are isolated by origin, including port.
    const page = DIST_DIR && fs.existsSync(path.join(DIST_DIR, 'index.html')) ? PUBLIC_PORT : DEV_WEB_PORT;
    const printLink = () => console.log(`Sign in a browser (one use, lasts 12 h; the desktop app needs none): http://127.0.0.1:${page}/login?code=${userKey.newLoginCode()}`);
    userKey.onLoginUsed = printLink;
    printLink();
  }
});

async function shutdown(): Promise<void> {
  watchdog.stop();
  ownMachines?.close();
  if (internalRemote) await internalRemote.close();
  else {
    await remote.stop();
    remoteAccess.flush();
  }
  terminals.closeAll();
  await manager.shutdown();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
