# Capture kit (ACH-217)

One kit for demos and UI checks, in place of ad-hoc shot scripts. Nothing it starts appears on the
screen (ALL-D20), and it closes everything it started before it returns or throws (ALL-N33).

## What it does

`shot()` (shot.ts) runs these steps:

1. Builds the web app into a temporary folder, unless you pass `distDir`.
2. Starts an isolated Rust PodCode child (instance.ts):
   - a free loopback port and its own data folder in the temp dir;
   - the Rust core and engine host, with no TS server, plus the web app;
   - agents seeded in the states you choose: `idle`, `working` with an activity line, `done` with a reply, or `error`.
3. Launches headless Chrome (chrome.ts):
   - `--headless=new` on a temporary profile;
   - the mock keychain, so macOS never asks for a password;
   - DevTools read from the profile's `DevToolsActivePort`.
4. Signs in through a one-time link and opens `path` in the `dark` or `light` theme at `scale`.
5. Takes a full shot and one crop per CSS selector.
6. Reads Chrome's CPU over the load and the shots.
7. Closes the page, the whole Chrome process group (TERM, then KILL), the profile, the instance and its folder, and the temporary build.

The instance never runs an engine and never reads your usage or logins:
- the real engine host calls local provider stand-ins;
- dreams get a stand-in engine;
- usage comes only from the seed;
- no paired machines and no remote access are started.

## Use

Build the native workspace first (`cargo build --release --locked --workspace --bins --manifest-path rust/Cargo.toml`).
The capture/soak test files prepare missing `podcode-core`, `podcode-engines` and `podcode-mcp`
executables through `tests/rustTestBinaries.ts`, including in a fresh pinned merge worktree.
The helper builds this checkout's release outputs with `--locked`; calls within a test worker
share a build and Cargo serializes concurrent workers. Standalone capture commands still require
the explicit build above.
`PODCODE_RUST_BIN` can select another built core; its sibling engine-host/MCP binaries must match.
Run each shot in its own process; the kit owns a disposable home and only loopback listeners.

ACH-518: `hooks()` now queues provider events. Call `await instance.flush()` before reading its cached
`manager.snapshot()` or capturing a just-updated frame. Activity text becomes the provider's Thinking
state. Tool events complete through the provider protocol; arbitrary entry IDs and in-place running-tool
updates from the old injected runner are not supported. `loginUrl()` returns the latest one-time code.
Claude, Codex and Antigravity usage use provider fixtures; an OrcaCode usage seed fails explicitly because
there is no corresponding reader. Historical demo generators ACH-67/77/79/82/169 are archival stubs;
existing HTML/images remain usable, and each stub names its original git source.

```sh
node scripts/capture-kit/shot.ts options.json
```

`options.json` holds the `ShotOptions` from shot.ts, for example:

```json
{
  "state": {
    "projects": ["web"],
    "agents": [
      { "name": "Ada", "state": "working", "prompt": "Fix the flaky test.", "activity": "Reading manager.ts" },
      { "name": "Bo", "engine": "codex", "state": "done", "prompt": "Add the export button.", "reply": "Added it, with a test." },
      { "name": "Cy" }
    ],
    "usage": { "claude": [{ "usedPercent": 64, "minutes": 300 }] }
  },
  "theme": "light", "scale": 2, "width": 1440, "height": 900, "path": "/",
  "crops": { "sidebar": "aside" },
  "out": "docs/demos/ACH-xxx/png", "name": "light-2x"
}
```

It prints the result as JSON:
- `full`: the full shot's file;
- `crops`: each crop's file, or `null` when its selector matched nothing;
- `cpu`: `seconds`, `wallMs` and `percent`;
- `errors`: uncaught page errors.

Chrome is found in this order:
1. `CHROME_PATH`;
2. Google Chrome, Chrome for Testing or Chromium in /Applications;
3. `google-chrome` or `chromium` on PATH.

Pass `chromePath` to choose one yourself.

## Built demos in PodCode's browser

The server serves `docs/demos` read-only at `/demos/<path>`. For example, `/demos/ACH-154/` opens that demo's `index.html`.
- It answers GET and HEAD only.
- It gives no listing and no dot files.
- It serves nothing outside `docs/demos`: real paths are checked, including symlinks.
- Pages get a sandboxed, opaque origin, so their scripts run but never act as the app.

Check that nothing is left running with this (ALL-N33):

```sh
LC_ALL=C ps -Ao pid,etime,command | grep podcode-capture
```
