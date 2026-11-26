# ACH-118: the Shimmer under reduced motion

Under `prefers-reduced-motion: reduce`, the shimmer's band is hidden and neither of its animations
runs. The label rests at its normal 40%, as the working spinner and the avatars already stop. With
normal motion nothing changes (ACH-69's compositor sweep, ACH-D153).

| Motion | Screenshot | What the page reports |
|---|---|---|
| Reduced | `reduced-motion-dark.png` | `.shimmer-sweep` display `none`; 0 shimmer animations running; text `rgba(235, 235, 235, 0.4)` |
| Normal | `normal-motion-dark.png` | `.shimmer-sweep` display `block`; 2 shimmer animations running (window and letters); same text colour |

Both come from a plain vite build of `feat/ACH-118-shimmer-reduced-motion`. The page is the app's
"Connecting…" line, kept on screen by a socket that never opens, served through the ACH-116 harness
(`docs/demos/ACH-116/capture/app.mjs`, mocked data, no PodCode server). Chrome emulates
`prefers-reduced-motion` for each screenshot.

```
npx vite build --outDir /tmp/ach118-dist --emptyOutDir
node docs/demos/ACH-118/shots.mjs /tmp/ach118-dist     # Chrome headless on CDP_PORT (default 9418)
```

The rule is pinned by tests/shimmerReducedMotion.test.ts.
