# Capture kit (ACH-217)

One kit for demos and UI checks, in place of ad-hoc shot scripts. Nothing it starts appears on the
screen (ALL-D20), and it closes everything it started before it returns or throws (ALL-N33).

## What it does

`shot()` (shot.ts) runs these steps:

1. Builds the web app into a temporary folder, unless you pass `distDir`.
2. Starts an isolated PodCode in the process (instance.ts):
   - a free loopback port and its own data folder in the temp dir;
   - the real server and web app;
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
- agents get stand-in runners;
- dreams get a stand-in engine;
- usage comes only from the seed;
- no paired machines and no remote access are started.

## Use

Run each shot in its own process. The server reads its port and data dir when its modules load.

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
