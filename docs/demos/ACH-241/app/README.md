# ACH-241 in the app: the ASCII styles (ACH-D201)

> Removed from the app in ACH-244 (ACH-D202): the user found the backgrounds too distracting. Home keeps
> its own faint logo halftone, as before ACH-240. This folder stays as the record; its scripts refer to
> code that no longer exists.

Settings > Appearance > Look > ASCII style appears while Background is ASCII. It offers:
- Orb, ACH-240's orb in characters and the default;
- Contours;
- Drift;
- Tunnel.

The choice is kept in this browser like the Background (`podcode:asciiStyle`).

Contours, Drift and Tunnel fill the whole centre, not a centred square. Because they run under every
line of every pane, they draw fainter than the orb:

| | Dark | Light |
|---|---|---|
| Orb in characters | 8% | 7% |
| Contours, Drift, Tunnel | 6% | 5.5% |

At 8%, Contours' lines crossed the Issues properties too strongly (Kai's note). At 6% the property
values read cleanly.

## Shots

The real app, offscreen through the capture kit (ALL-D20). The shots are in `png/`, named
`{issues,transcript}-{contours,drift,tunnel}-{dark,light}.png`:
- `issues` has one issue open, with its properties;
- `transcript` has a finished turn with a long reply.

Each was taken at 2x and kept small for the repo: 1440 px wide, in 128 colours. `shots.mjs` builds the
app into /tmp with `shim.html` added. The shim sets the Background and ASCII style, adds issues, and
opens the panes; it is never in the app.

```sh
node docs/demos/ACH-241/app/shots.mjs
```
