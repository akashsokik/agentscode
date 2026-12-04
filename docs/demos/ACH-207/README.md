# ACH-207: the Issues board, as built (ACH-D186, look approved as ACH-D187)

These are screenshots of the built app, offscreen, to compare with the approved demo (`docs/demos/ACH-208/png`).
They come from a vite build of `web/` on ACH-121's mocked app, with no PodCode server: the same 20 issues
as the demo, the Issues pane filling a 1440 × 860 window at 2x, dark and light.

- `1-list-with-toggle-*.png`: the list, with the List / Board toggle (`Segmented`) in the header.
- `2-board-*.png`: the board: status columns in the backlog order, with Done and Canceled folded at the end.
- `3-board-dragging-*.png`: ACH-209 held over In progress, dragged with real pointer events.

```sh
./node_modules/.bin/vite build --outDir /tmp/ach207-dist
node docs/demos/ACH-207/shots.mjs /tmp/ach207-dist   # its own headless Chrome, closed when done
```

The detail's "In git" line reads "Could not read" because the mock answers no git links.
