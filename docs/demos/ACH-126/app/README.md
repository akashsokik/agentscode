# ACH-126 build: solid avatars in the app, before and after

These are the app's avatars before (main a349a9e, the dots) and after this branch, where the default
is Solid on the Dark tile (ACH-D163). They are drawn as in the first ACH-126 demo (948a58d):
- every head in square cells, drawn as the logo's solid mark is;
- the logo's near-black tile, or that tile tinted with 30% of the agent's colour;
- in colour, or in ink: the text colour bare, chalk on a tile.

The SuperAgent keeps the Square, which is the logo's solid mark. The pictures come from vite builds
of both, using the ACH-121 fixture team. Reduce motion is on, so no face is caught mid-blink. Mo is
waiting (eyes up) and Eli's last turn failed (eyes down).

`png/`, each in dark and light:
- `home-{before,after}-*.png`: Home, with the sidebar's agents at 20 px, the crew at 34 px (the
  SuperAgent at 40), the composer's chips and the agent rows.
- `agent-{before,after}-*.png`: Cy's transcript with the overview open. It shows the tab at 14 px,
  the turn line at 22 px, the overview header at 25 px and the team rows.
- `closeup-{sidebar,crew,header}-{before,after}-*.png`: the same places at 4x. `-after-ink` is the
  after with Appearance > Avatars set to Ink.
- `closeup-picker-{before,after}-*.png`: Agent settings' avatar picker at 4x, with twelve heads and
  eighteen colours. It is always in colour, and the chosen head keeps its highlight.

Rebuild:

```
(main)   npx vite build --outDir /tmp/ach126-before-dist --emptyOutDir
(branch) npx vite build --outDir /tmp/ach126-after-dist --emptyOutDir
node docs/demos/ACH-126/app/shots.mjs /tmp/ach126-before-dist /tmp/ach126-after-dist   # Chrome headless on CDP_PORT (9431)
```
