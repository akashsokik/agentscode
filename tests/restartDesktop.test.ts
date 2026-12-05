import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { scriptEnv, tempDir, waitFor } from './helpers.ts';

/**
 * How long one run of restart-desktop.sh may take here (ACH-248). Its restart step alone took about
 * 28 s while a desktop build loaded the machine (ALL-N43), so a 30 s budget failed tests whose script
 * was only slow, and merge_issue refused a merge for it. A passing run takes a second or two.
 */
const RUN_BUDGET_MS = 120_000;

const SCRIPT = path.join(import.meta.dirname, '..', 'scripts', 'restart-desktop.sh');
/** The script drives a Mac app (ditto, osascript, open, a .app bundle), so it is tested only on macOS; CI checks run on Linux. */
const MAC_ONLY = { skip: process.platform !== 'darwin' ? 'scripts/restart-desktop.sh is macOS-only (ditto, osascript, open)' : false };

/**
 * scripts/restart-desktop.sh against a stand-in app: a real process (so kill works on it), with
 * osascript, lsappinfo, curl, open and pgrep faked on PATH. `quit` is what the app does when asked
 * to quit: exit, hang with its server stopped (the browser-holder hang), or hold with its server
 * still up (a dialog).
 */
function world(quit: 'exits' | 'hangs' | 'holds') {
  const dir = tempDir('restart');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const pidFile = path.join(dir, 'app.pid');
  const serverUp = path.join(dir, 'server.up');
  const opened = path.join(dir, 'opened');
  const app = path.join(dir, 'Applications', 'PodCode.app');
  const build = path.join(dir, 'release', 'mac-arm64', 'PodCode.app');
  for (const [root, mark, commit] of [[app, 'old', 'old1234'], [build, 'new', 'new5678']] as const) {
    fs.mkdirSync(path.join(root, 'Contents', 'MacOS'), { recursive: true });
    fs.writeFileSync(path.join(root, 'Contents', 'MacOS', 'PodCode'), '#!/bin/sh\n', { mode: 0o755 });
    fs.writeFileSync(path.join(root, 'build.txt'), mark);
    fs.mkdirSync(path.join(root, 'Contents', 'Resources', 'app', 'out', 'dist'), { recursive: true });
    fs.writeFileSync(path.join(root, 'Contents', 'Resources', 'app', 'out', 'dist', 'build.json'), JSON.stringify({ version: '0.3.3', commit, date: '2026-11-24T13:10:42.473Z' }));
  }
  const launch = () => {
    const child = spawn('sleep', ['600'], { detached: true, stdio: 'ignore' });
    child.unref();
    fs.writeFileSync(pidFile, String(child.pid));
    fs.writeFileSync(serverUp, '');
  };
  launch();
  // 'stubborn': an app that ignores quit and survives kill (set by a test, or by opening when 'stubborn-on-open' exists).
  const stubborn = path.join(dir, 'stubborn');
  const alive = `{ [ -f "${stubborn}" ] || { [ -f "${pidFile}" ] && kill -0 "$(cat "${pidFile}")" 2>/dev/null; }; }`;
  const quitAction = quit === 'exits' ? `kill "$(cat "${pidFile}")"; rm -f "${serverUp}"` : quit === 'hangs' ? `rm -f "${serverUp}"` : ':';
  // 'deaf': an app that ignores quit (set by opening when 'deaf-on-open' exists); it also ignores SIGTERM, so only SIGKILL ends it.
  const deaf = path.join(dir, 'deaf');
  const fakes: Record<string, string> = {
    osascript: `case "$*" in *"is running"*) if ${alive}; then echo true; else echo false; fi ;; *quit*) [ -f "${stubborn}" ] || [ -f "${deaf}" ] || { ${quitAction}; } ;; esac`,
    lsappinfo: `${alive} && echo "\\"pid\\"=$(cat "${pidFile}")"`,
    // /api/health: the file 'health' when there is one (an old app's page, a window that never signed in), else signed in and idle.
    // /build.json: the file 'served' when there is one, else the new build's commit (the opened app serves what it is).
    curl: `[ -f "${serverUp}" ] || exit 7; case "$*" in *"/dev/null"*) exit 0 ;; *"/api/health"*) if [ -f "${dir}/health" ]; then cat "${dir}/health"; else echo '{"ok":true,"busyAgents":0,"queued":0,"window":true}'; fi ;; *"/build.json"*) if [ -f "${dir}/served" ]; then cat "${dir}/served"; else echo '{"version":"0.3.3","commit":"new5678"}'; fi ;; *) if [ -f "${dir}/state" ]; then cat "${dir}/state"; else echo '{"agents":[]}'; fi ;; esac`,
    // Opening the app starts a new stand-in.
    // Also records any PODCODE_/AGENTSCODE_ setting the opened app would inherit.
    open: `[ -f "${dir}/stubborn-on-open" ] && touch "${stubborn}"; echo "$1" >> "${opened}"; env | grep -E '^(PODCODE|AGENTSCODE)_' >> "${opened}.env"; if [ -f "${dir}/deaf-on-open" ]; then rm -f "${dir}/deaf-on-open"; touch "${deaf}"; sh -c 'trap "" TERM; exec sleep 600' >/dev/null 2>&1 & else rm -f "${deaf}"; sleep 600 >/dev/null 2>&1 & fi; echo $! > "${pidFile}"; touch "${serverUp}"`,
    pgrep: 'exit 1',
  };
  for (const [name, body] of Object.entries(fakes)) fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const env = {
    ...scriptEnv(),
    PATH: `${bin}:${process.env.PATH}`,
    AGENTSCODE_APP: app,
    AGENTSCODE_PREV: path.join(dir, 'PodCode.app.prev'),
    AGENTSCODE_NEW_BUILD: build,
    AGENTSCODE_LOCK: path.join(dir, 'lock'),
    PODCODE_LEGACY_LOCK: path.join(dir, 'legacy-lock'),
    AGENTSCODE_TICK: '0.01',
  };
  // The script's run, awaited for its exit code and output; `output()` is what it has said so far, so a
  // test can wait for the script to reach a step before changing the fake app (ACH-139, as ACH-108).
  // A run that outlasts RUN_BUDGET_MS fails as a timeout, saying so, never as a wrong exit code (ACH-248).
  const run = (...args: string[]) => {
    let said = '';
    const done = new Promise<{ code: number; out: string }>((resolve, reject) => {
      const child = execFile('/bin/sh', [SCRIPT, ...args], { env, timeout: RUN_BUDGET_MS }, (err, stdout, stderr) => {
        const out = `${stdout}${stderr}`;
        if (err?.killed) {
          reject(new Error(`restart-desktop.sh ${args.join(' ')} did not finish within the test's ${RUN_BUDGET_MS / 1000} s budget (is the machine loaded?). It said:\n${out}`));
          return;
        }
        resolve({ code: err ? Number(err.code ?? 1) : 0, out });
      });
      child.stdout?.on('data', chunk => { said += chunk; });
      child.stderr?.on('data', chunk => { said += chunk; });
    });
    // A test may still be waiting for a step when the run times out; it hears of it when it awaits the run.
    done.catch(() => {});
    return Object.assign(done, { output: () => said });
  };
  const pid = () => Number(fs.readFileSync(pidFile, 'utf8'));
  const isAlive = (p: number) => { try { process.kill(p, 0); return true; } catch { return false; } };
  const installed = () => fs.readFileSync(path.join(app, 'build.txt'), 'utf8');
  const cleanup = () => { fs.rmSync(stubborn, { force: true }); try { process.kill(pid(), 'SIGKILL'); } catch { /* gone */ } };
  return { dir, app, build, env, run, pid, isAlive, installed, opened, cleanup };
}

test('a normal quit: the new build goes in, the old one is kept, and the app is opened', MAC_ONLY, async () => {
  const w = world('exits');
  const before = w.pid();
  try {
    const { code, out } = await w.run();
    assert.equal(code, 0, out);
    assert.equal(w.isAlive(before), false);
    assert.equal(w.installed(), 'new');
    assert.equal(execFileSync('/usr/bin/xattr', ['-p', 'com.podcode.build-root', w.app], { encoding: 'utf8' }).trimEnd(), fs.realpathSync(w.dir));
    assert.equal(fs.readFileSync(path.join(w.dir, 'PodCode.app.prev', 'build.txt'), 'utf8'), 'old');
    assert.equal(fs.readFileSync(w.opened, 'utf8').trim(), w.app);
    assert.equal(fs.readFileSync(`${w.opened}.env`, 'utf8'), '', 'the opened app inherits none of the path overrides it was given');
    assert.match(out, /Restarted onto/);
    assert.equal(fs.existsSync(w.env.AGENTSCODE_LOCK), false, 'the lock is released');
  } finally { w.cleanup(); }
});

test('the browser-holder hang: server gone but the process stays, so it is ended and the restart goes on', MAC_ONLY, async () => {
  const w = world('hangs');
  const stuck = w.pid();
  try {
    const { code, out } = await w.run();
    assert.equal(code, 0, out);
    assert.match(out, /browser-holder quit hang\); ending process \d+/);
    assert.equal(w.isAlive(stuck), false, 'the stuck process was ended');
    assert.equal(w.installed(), 'new');
    assert.ok(fs.existsSync(w.opened));
  } finally { w.cleanup(); }
});

test('a quit held while the server still answers (a dialog): nothing is killed, swapped or reopened', MAC_ONLY, async () => {
  const w = world('holds');
  const app = w.pid();
  try {
    const { code, out } = await w.run();
    assert.equal(code, 1);
    assert.match(out, /still answers after 60s .*left as is/);
    assert.equal(w.isAlive(app), true, 'the running app is untouched');
    assert.equal(w.installed(), 'old');
    assert.equal(fs.existsSync(w.opened), false);
  } finally { w.cleanup(); }
});

test('no build, or another restart already waiting: nothing happens', MAC_ONLY, async () => {
  const w = world('exits');
  const app = w.pid();
  try {
    fs.rmSync(w.build, { recursive: true });
    const missing = await w.run();
    assert.equal(missing.code, 1);
    assert.match(missing.out, /No build at/);
    assert.equal(w.isAlive(app), true);
    fs.mkdirSync(w.env.AGENTSCODE_LOCK);
    const locked = await w.run('--when-idle');
    assert.equal(locked.code, 0);
    assert.match(locked.out, /Another restart is waiting/);
    assert.equal(w.isAlive(app), true);
    assert.equal(fs.existsSync(w.env.AGENTSCODE_LOCK), true, 'the other waiter keeps its lock');
  } finally { w.cleanup(); }
});

test('a live waiter holding the AgentsCode-era lock counts as another restart waiting', MAC_ONLY, async () => {
  const w = world('exits');
  const app = w.pid();
  try {
    fs.mkdirSync(w.env.PODCODE_LEGACY_LOCK);
    fs.writeFileSync(path.join(w.env.PODCODE_LEGACY_LOCK, 'pid'), String(process.pid));
    const r = await w.run('--when-idle');
    assert.equal(r.code, 0);
    assert.match(r.out, /Another restart is waiting \(.*legacy-lock\)/);
    assert.equal(w.isAlive(app), true);
    assert.equal(fs.existsSync(w.env.AGENTSCODE_LOCK), false, 'its own lock was not taken');
  } finally { w.cleanup(); }
});

test('--when-idle restarts after two idle checks in a row', MAC_ONLY, async () => {
  const w = world('exits');
  try {
    const { code, out } = await w.run('--when-idle');
    assert.equal(code, 0, out);
    assert.equal((out.match(/busy=0 asking=0 queued=0 building=0/g) ?? []).length, 2);
    assert.match(out, /No agent mid-turn and no build running: restarting/);
    assert.equal(w.installed(), 'new');
  } finally { w.cleanup(); }
});

test('if the current app cannot be moved aside, nothing is copied into it and the old app reopens (exit 1)', MAC_ONLY, async () => {
  const w = world('exits');
  const prev = w.env.AGENTSCODE_PREV;
  // A leftover .prev that cannot be removed: rm -rf fails, so the app must not be replaced.
  fs.mkdirSync(path.join(prev, 'stuck'), { recursive: true });
  fs.chmodSync(prev, 0o555);
  try {
    const { code, out } = await w.run();
    assert.equal(code, 1, out);
    assert.match(out, /Could not move the current app/);
    assert.doesNotMatch(out, /Restarted onto/);
    assert.equal(fs.existsSync(path.join(w.app, 'PodCode.app')), false, 'no nested copy inside the old bundle');
    assert.equal(w.installed(), 'old');
    assert.equal(fs.readFileSync(w.opened, 'utf8').trim(), w.app, 'the old app is reopened');
    assert.equal(fs.existsSync(w.env.AGENTSCODE_LOCK), false);
  } finally {
    fs.chmodSync(prev, 0o755);
    w.cleanup();
  }
});

test('with no app installed, a restart does nothing', MAC_ONLY, async () => {
  const w = world('exits');
  try {
    fs.rmSync(w.app, { recursive: true });
    const { code, out } = await w.run();
    assert.equal(code, 1);
    assert.match(out, /No app at .* to replace/);
    assert.equal(fs.existsSync(w.app), false);
    assert.equal(fs.existsSync(w.opened), false);
  } finally { w.cleanup(); }
});

test('a lock left by a waiter that is gone is taken over; one held by a live waiter is not', MAC_ONLY, async () => {
  const w = world('exits');
  try {
    fs.mkdirSync(w.env.AGENTSCODE_LOCK);
    fs.writeFileSync(path.join(w.env.AGENTSCODE_LOCK, 'pid'), String(process.pid));
    const held = await w.run();
    assert.equal(held.code, 0);
    assert.match(held.out, /Another restart is waiting/);
    assert.equal(w.installed(), 'old');
    // The waiter is gone (a pid nothing runs as): its lock is stale.
    fs.writeFileSync(path.join(w.env.AGENTSCODE_LOCK, 'pid'), '999999');
    const stale = await w.run();
    assert.equal(stale.code, 0, stale.out);
    assert.match(stale.out, /Taking over a stale lock \(999999\)/);
    assert.equal(w.installed(), 'new');
    assert.equal(fs.existsSync(w.env.AGENTSCODE_LOCK), false, 'released when done');
  } finally { w.cleanup(); }
});

test('a new app whose window never signs in and that does not serve its build is rolled back, completely (Rhea M2, ACH-103)', MAC_ONLY, async () => {
  const w = world('exits');
  try {
    fs.writeFileSync(path.join(w.dir, 'health'), '{"ok":true,"busyAgents":0,"window":false}');
    fs.writeFileSync(path.join(w.dir, 'served'), '{"version":"0.3.3","commit":"7751a5f"}');
    const { code, out } = await w.run();
    assert.equal(code, 1, out);
    assert.match(out, /window never signed in and it is not serving new5678; putting the previous app back/);
    assert.match(out, /Rolled back: the previous app is back at .* and running\./);
    assert.equal(w.installed(), 'old', 'the previous app is back');
    assert.deepEqual(fs.readFileSync(w.opened, 'utf8').trim().split('\n'), [w.app, w.app], 'opened, then reopened as it was');
    assert.equal(fs.readdirSync(path.dirname(w.app)).filter(f => f.includes('.failed-')).length, 0, 'the failed copy is gone');
  } finally { w.cleanup(); }
});

test('a new app whose window signed in but whose page threw an uncaught error is rolled back (ACH-201)', MAC_ONLY, async () => {
  const w = world('exits');
  try {
    // The blank 0.4.2 builds: the page redeemed its ticket (window:true), then React failed to start.
    fs.writeFileSync(path.join(w.dir, 'health'), JSON.stringify({ ok: true, busyAgents: 0, queued: 0, window: true, rendererError: { kind: 'uncaught', message: "Uncaught TypeError: Cannot read properties of null (reading 'useSyncExternalStore')", at: '2026-12-04T13:00:00.000Z' } }));
    const { code, out } = await w.run();
    assert.equal(code, 1, out);
    assert.match(out, /The new app's window signed in but its page failed: Uncaught TypeError: Cannot read properties of null \(reading 'useSyncExternalStore'\)\. See renderer-errors\.log .* Putting the previous app back\./);
    assert.match(out, /Rolled back: the previous app is back at .* and running\./);
    assert.equal(w.installed(), 'old');
  } finally { w.cleanup(); }
});

test('a signed-in window with no renderer error (null, or an app from before it) is a restart done (ACH-201)', MAC_ONLY, async () => {
  for (const health of [{ ok: true, busyAgents: 0, queued: 0, window: true, rendererError: null }, { ok: true, busyAgents: 0, queued: 0, window: true }]) {
    const w = world('exits');
    try {
      fs.writeFileSync(path.join(w.dir, 'health'), JSON.stringify(health));
      const { code, out } = await w.run();
      assert.equal(code, 0, out);
      assert.match(out, /Restarted onto /);
      assert.equal(w.installed(), 'new');
    } finally { w.cleanup(); }
  }
});

test('a slow window on a healthy new app that serves its build: left running, never rolled back (ACH-103)', MAC_ONLY, async () => {
  const w = world('exits');
  try {
    // 2026-11-24 13:15: health ok and build.json the new commit, but no window sign-in within the wait.
    fs.writeFileSync(path.join(w.dir, 'health'), '{"ok":true,"busyAgents":0,"window":false}');
    const { code, out } = await w.run();
    assert.equal(code, 0, out);
    assert.match(out, /its server is healthy and serves new5678, but its window has not signed in yet .*Left running; the previous app is in/);
    assert.doesNotMatch(out, /putting the previous app back|ROLLBACK/);
    assert.equal(w.installed(), 'new');
    assert.equal(fs.readFileSync(w.opened, 'utf8').trim().split('\n').length, 1, 'opened once, not reopened');
    assert.equal(fs.readFileSync(path.join(w.dir, 'PodCode.app.prev', 'build.txt'), 'utf8'), 'old', 'the previous app is kept');
  } finally { w.cleanup(); }
});

test('a broken new app that ignores quit and SIGTERM is ended with SIGKILL, and the rollback completes (ACH-103)', MAC_ONLY, async () => {
  const w = world('exits');
  try {
    fs.writeFileSync(path.join(w.dir, 'health'), '{"ok":true,"busyAgents":0,"window":false}');
    fs.writeFileSync(path.join(w.dir, 'served'), '{"error":"No such API route."}');
    fs.writeFileSync(path.join(w.dir, 'deaf-on-open'), '');
    const { code, out } = await w.run();
    assert.equal(code, 1, out);
    assert.match(out, /Rolled back: the previous app is back/);
    assert.equal(w.installed(), 'old');
    assert.equal(fs.readFileSync(w.opened, 'utf8').trim().split('\n').length, 2, 'the previous app relaunched');
  } finally { w.cleanup(); }
});

test('busy agents: the health count when it is JSON; an old app that answers health with its page is asked /api/state (Rhea M1)', MAC_ONLY, async () => {
  const w = world('exits');
  const script = fs.readFileSync(SCRIPT, 'utf8');
  const start = script.indexOf('busy_agents() {');
  const fn = script.slice(start, script.indexOf('\n}\n', start) + 3);
  const busy = () => new Promise<string>(resolve => execFile('/bin/sh', ['-c', `PORT=4320; ${fn}\nbusy_agents`], { env: w.env }, (_e, out) => resolve(String(out).trim())));
  try {
    fs.writeFileSync(path.join(w.dir, 'health'), '{"ok":true,"busyAgents":3,"window":true}');
    assert.equal(await busy(), '3');
    fs.writeFileSync(path.join(w.dir, 'health'), '<!doctype html><html><body>PodCode</body></html>');
    fs.writeFileSync(path.join(w.dir, 'state'), JSON.stringify({ agents: [{ status: 'working' }, { status: 'idle' }, { status: 'waiting' }] }));
    assert.equal(await busy(), '2', 'the old app\'s page is not JSON: /api/state counts');
    // A newer app's refusal is not "0 busy" (Rhea L2): only an agents list counts.
    fs.writeFileSync(path.join(w.dir, 'state'), '{"error":"This window is not signed in to PodCode\'s server."}');
    fs.writeFileSync(path.join(w.dir, 'health'), '{"error":"No such API route."}');
    assert.equal(await busy(), '-1', 'a 401 body is unknown, never idle');
    fs.writeFileSync(path.join(w.dir, 'state'), '{"agents":[]}');
    assert.equal(await busy(), '0', 'an empty agents list is idle');
    fs.rmSync(path.join(w.dir, 'server.up'));
    assert.equal(await busy(), '-1', 'no answer at all');
  } finally { w.cleanup(); }
});

test('a broken new app that will not exit even when killed is left running, never swapped under it: exit 2 (Rhea L1, ACH-103)', MAC_ONLY, async () => {
  const w = world('exits');
  try {
    fs.writeFileSync(path.join(w.dir, 'health'), '{"ok":true,"busyAgents":0,"window":false}');
    fs.writeFileSync(path.join(w.dir, 'served'), '{"version":"0.3.3","commit":"7751a5f"}');
    fs.writeFileSync(path.join(w.dir, 'stubborn-on-open'), '');
    const { code, out } = await w.run();
    assert.equal(code, 2, out);
    assert.match(out, /putting the previous app back/);
    assert.match(out, /ROLLBACK INCOMPLETE: the new app would not exit, so nothing was swapped\. It is still installed and running; the previous app is in/);
    assert.equal(w.installed(), 'new', 'the bundle of the running app was not touched');
    assert.equal(fs.readFileSync(path.join(w.dir, 'PodCode.app.prev', 'build.txt'), 'utf8'), 'old', 'the previous app is kept');
    assert.equal(fs.readFileSync(w.opened, 'utf8').trim().split('\n').length, 1, 'not reopened');
  } finally { w.cleanup(); }
});

test('a plain restart never cuts work silently: mid-turn agents or queued messages leave everything as is (ACH-103)', MAC_ONLY, async () => {
  const w = world('exits');
  const app = w.pid();
  try {
    fs.writeFileSync(path.join(w.dir, 'health'), '{"ok":true,"busyAgents":2,"queued":0,"window":true}');
    const busy = await w.run();
    assert.equal(busy.code, 1, busy.out);
    assert.match(busy.out, /Not restarting: 2 agent\(s\) mid-turn and 0 message\(s\) queued\. .*Use --when-idle to wait for them, or --force\. Nothing changed\./);
    fs.writeFileSync(path.join(w.dir, 'health'), '{"ok":true,"busyAgents":0,"queued":3,"window":true}');
    const queued = await w.run();
    assert.equal(queued.code, 1, queued.out);
    assert.match(queued.out, /Not restarting: 0 agent\(s\) mid-turn and 3 message\(s\) queued/);
    assert.equal(w.isAlive(app), true, 'the running app is untouched');
    assert.equal(w.installed(), 'old');
    assert.equal(fs.existsSync(w.opened), false);
  } finally { w.cleanup(); }
});

test('--force restarts anyway and says what it cuts (ACH-103)', MAC_ONLY, async () => {
  const w = world('exits');
  try {
    fs.writeFileSync(path.join(w.dir, 'health'), '{"ok":true,"busyAgents":1,"queued":2,"window":true}');
    const { code, out } = await w.run('--force');
    assert.equal(code, 0, out);
    assert.match(out, /Forcing a restart with 1 agent\(s\) mid-turn and 2 message\(s\) queued: those turns stop .*prompts queued behind the turns are dropped\./);
    assert.match(out, /Restarted onto/);
    assert.equal(w.installed(), 'new');
  } finally { w.cleanup(); }
});

test('--when-idle waits for queued messages too, not just mid-turn agents (ACH-103)', MAC_ONLY, async () => {
  const w = world('exits');
  try {
    fs.writeFileSync(path.join(w.dir, 'health'), '{"ok":true,"busyAgents":0,"queued":1,"window":true}');
    const running = w.run('--when-idle');
    // Only once the waiter has seen the queued message does it drain: a fixed wait raced its first check (ACH-139).
    await waitFor(() => running.output().includes('busy=0 asking=0 queued=1 building=0'), 'the waiter to see the queued message', RUN_BUDGET_MS);
    fs.writeFileSync(path.join(w.dir, 'health'), '{"ok":true,"busyAgents":0,"queued":0,"window":true}');
    const { code, out } = await running;
    assert.equal(code, 0, out);
    assert.match(out, /busy=0 asking=0 queued=1 building=0/);
    assert.ok(out.indexOf('busy=0 asking=0 queued=1') < out.indexOf('restarting'), 'no restart while a message was queued');
    assert.equal(w.installed(), 'new');
  } finally { w.cleanup(); }
});

test('--when-idle restarts while only mail held for the SuperAgent waits: it is stored and survives (ACH-119)', MAC_ONLY, async () => {
  const w = world('exits');
  try {
    // 2026-11-26: a report held by the SuperAgent's budget kept queued at 1 and the waiter gave up
    // twice. The app now reports it as held, apart from queued.
    fs.writeFileSync(path.join(w.dir, 'health'), '{"ok":true,"busyAgents":0,"askingUser":0,"queued":0,"held":2,"window":true}');
    const { code, out } = await w.run('--when-idle');
    assert.equal(code, 0, out);
    assert.equal((out.match(/busy=0 asking=0 queued=0 building=0 held=2/g) ?? []).length, 2, 'two idle checks, the held mail shown');
    assert.match(out, /restarting/);
    assert.equal(w.installed(), 'new');
  } finally { w.cleanup(); }
});

test('--when-idle still waits while mail can be delivered, held mail or not (ACH-119)', MAC_ONLY, async () => {
  const w = world('exits');
  try {
    fs.writeFileSync(path.join(w.dir, 'health'), '{"ok":true,"busyAgents":0,"askingUser":0,"queued":1,"held":2,"window":true}');
    const running = w.run('--when-idle');
    // Only once the waiter has seen the deliverable message does it drain (ACH-139: no fixed wait).
    await waitFor(() => running.output().includes('busy=0 asking=0 queued=1 building=0 held=2'), 'the waiter to see the deliverable message', RUN_BUDGET_MS);
    fs.writeFileSync(path.join(w.dir, 'health'), '{"ok":true,"busyAgents":0,"askingUser":0,"queued":0,"held":2,"window":true}');
    const { code, out } = await running;
    assert.equal(code, 0, out);
    assert.match(out, /busy=0 asking=0 queued=1 building=0 held=2/);
    assert.ok(out.indexOf('queued=1') < out.indexOf('restarting'), 'no restart while a message could be delivered');
    assert.equal(w.installed(), 'new');
  } finally { w.cleanup(); }
});

test('--when-idle that gives up changes nothing and exits 1, as the header says (ACH-117)', MAC_ONLY, async () => {
  const w = world('exits');
  try {
    fs.writeFileSync(path.join(w.dir, 'health'), '{"ok":true,"busyAgents":1,"askingUser":0,"queued":0,"window":true}');
    Object.assign(w.env, { PODCODE_IDLE_CHECKS: '3' });
    const { code, out } = await w.run('--when-idle');
    assert.equal(code, 1, out);
    assert.equal((out.match(/busy=1 asking=0 queued=0 building=0/g) ?? []).length, 3);
    assert.match(out, /Gave up after 3 checks: agents stayed busy or messages stayed queued\. Nothing changed\./);
    assert.equal(w.installed(), 'old');
    assert.equal(fs.existsSync(w.opened), false, 'nothing was opened');
  } finally { w.cleanup(); }
});

test('--when-idle does not wait for an agent that only waits on the user\'s answer to a question; real work still holds it (ACH-117)', MAC_ONLY, async () => {
  const w = world('exits');
  try {
    Object.assign(w.env, { PODCODE_IDLE_CHECKS: '3' });
    // One busy agent that is only asking the user: idle, so the restart goes ahead and says so.
    fs.writeFileSync(path.join(w.dir, 'health'), '{"ok":true,"busyAgents":1,"askingUser":1,"queued":0,"window":true}');
    const asked = await w.run('--when-idle');
    assert.equal(asked.code, 0, asked.out);
    assert.equal((asked.out.match(/busy=0 asking=1 queued=0 building=0/g) ?? []).length, 2);
    assert.match(asked.out, /1 agent\(s\) only waiting for your answer to a question: restarting\. Their turns stop with a PodCode restarted note/);
    assert.equal(w.installed(), 'new');
  } finally { w.cleanup(); }

  // Two busy, one of them only asking: the other is working, so it waits, and gives up (exit 1).
  const v = world('exits');
  try {
    Object.assign(v.env, { PODCODE_IDLE_CHECKS: '2' });
    fs.writeFileSync(path.join(v.dir, 'health'), '{"ok":true,"busyAgents":2,"askingUser":1,"queued":0,"window":true}');
    const working = await v.run('--when-idle');
    assert.equal(working.code, 1, working.out);
    assert.match(working.out, /busy=1 asking=1 queued=0 building=0/);
    assert.equal(v.installed(), 'old');
    // An app from before askingUser: every busy agent counts, as before.
    fs.writeFileSync(path.join(v.dir, 'health'), '{"ok":true,"busyAgents":1,"queued":0,"window":true}');
    const older = await v.run('--when-idle');
    assert.equal(older.code, 1, older.out);
    assert.match(older.out, /busy=1 asking=0 queued=0 building=0/);
    // A count that claims more askers than busy agents is capped: never a negative "busy".
    fs.writeFileSync(path.join(v.dir, 'health'), '{"ok":true,"busyAgents":1,"askingUser":5,"queued":0,"window":true}');
    const capped = await v.run('--when-idle');
    assert.match(capped.out, /busy=0 asking=1 queued=0 building=0/);
    assert.equal(capped.code, 0, capped.out);
  } finally { v.cleanup(); }
});
