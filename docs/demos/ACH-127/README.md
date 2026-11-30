# ACH-127: the Tinted tile, copied from the reference

The user sent a sidebar screenshot: Dee, Hal, Kai and Lux, with chalk heads on one dark, warm brown tile.
The tile has a soft mottle, light from the upper right, and darker edges. The user asked for that tile in
other colours. This demo copies that tile and changes only its hue, per agent, to the agent's
own palette colour. It is one option, and it adds no other effect. It is a demo only: web/ and shared/
are unchanged.

## How it is made (tile.mjs)

- **The reference.** `reference/dee.png`, `hal.png`, `kai.png` and `lux.png` are the four tiles cropped
  from the screenshot, with nothing else of it. Their heads are PodCode's own 9 x 9 masks, cell for cell.
- **The tile, lifted.** The four tiles carry the same texture (their pixels correlate 0.92 to 0.98).
  Each is resampled to a 160 px square, because the screenshot is about 5% taller than wide. The plate
  takes one tile's own pixels wherever that tile shows, and the next tile's where its head covers it.
  Behind the middle of every head none of the four shows the tile. There the plate is the light around
  it, smoothed in, plus a mottle of the same size and strength. A head covers nearly all of that area;
  only the face's gaps show it.
- **The hue.** In OKLab, every pixel keeps its lightness and chroma and turns its hue by one angle: from
  the reference's brown to the agent's colour (`AVATAR_FILL`). So every tile has the brown's darkness,
  mottle, light and edge falloff. Measured over the plate, each of the 12 hues used keeps the brown's
  mean L (0.3234) and C (0.0300) exactly, with no clipping.
- **As in the reference.**
  - Heads are chalk `#e7e7e7`, measured from the reference. (PodCode's chalk on a tile is `#f5f5f5`.)
  - Corners are 4 on the 32 grid, also measured. (PodCode's tile is 7, `AVATAR_TILE_BOX`.)
  - The colour-head rows use the same tiles, for comparison.
- **Not copied.** A 1 px dark ring hugs each head in the screenshot. It is the screenshot's sharpening,
  and at real sizes it is under a pixel.
- **The team.** All 17 agents PodCode has on 2026-11-30, each with the look PodCode gives it.
  - Five colours are shared by two agents, so those pairs share a tile hue: Fen and Oz (orange),
    Ada and Mo (amber), Rhea and Nia (slate), Cy and Jun (olive), Eli and Lux (rose).
  - Every other agent's tile differs.

## PNGs (png/)

| File | What it shows |
|---|---|
| `sheet-dark.png`, `sheet-light.png` | At 2x, chalk heads first, then colour heads: the Home crew row (34 px, the SuperAgent 40), every agent at 34 / 40 px with its name, and at 20 px |
| `closeup-dark.png`, `closeup-light.png` | 40 px at 4x. Rows: the reference's four tiles (on their own dark page), the copy with its brown kept, the same four in their own hues with chalk heads, then with colour heads |
| `closeup-20-dark.png`, `closeup-20-light.png` | The whole team at 20 px, at 4x, chalk and colour |

The copy's brown is 1.9 to 3.8 levels of 255 from each reference tile on average, where the reference
shows its tile.

## Retake

No browser and no server:

```
node docs/demos/ACH-127/png.mjs
```

`png.mjs` uses Lux's PNG writer and bitmap font (feat/ACH-127-tinted-effect, d12a394).

## In the app (feat/ACH-127-tile-build, ACH-D165)

- `shared/avatarTileTextureData.ts` holds the approved tile's brown at 48 x 48 (6.9 KB, 9 KB as base64).
  `node docs/demos/ACH-127/texture.mjs` writes it from `tile.mjs`.
- `shared/avatarTileTexture.ts` turns the hue in OKLab to the agent's colour and builds a PNG data URL,
  once per colour. It uses stored deflate blocks, so it needs no canvas or zlib, and it gives the same
  bytes in the app and in Node.
- The Tinted tile part carries that texture and the reference's corner (4). `AvatarGlyph` draws it as an
  image clipped to the rounded tile, over the flat mix it had before. Dark and No tile are unchanged.
  So are the heads: on a tile they stay the logo's chalk, `#f5f5f5`.
- `png/build-before-after-dark.png` and `-light.png` (`node docs/demos/ACH-127/build.mjs`) show the app's
  Tinted tile before and after. They are drawn from `avatarParts` and the shipped texture, which is
  scaled bilinearly as the browser scales it. They show the whole team at 34 / 40 px and at 20 px, with
  chalk and colour heads.
