/**
 * PodCode's mark for the menu bar (ACH-D161, placements ACH-D63): the logo's solid cells
 * (shared/logo.ts, the SuperAgent's head at 16 to 22 px) as a template image, the face's gaps left
 * clear, so macOS tints it for a light or dark menu bar. Drawn here, with no Electron, so nothing has
 * to ship beside the app and it can be tested.
 */
import { logoCells } from '../shared/logo.ts';

/**
 * The logo's solid cells as BGRA pixels, `size` px square (black; the alpha is the shape): 4 x 4
 * samples a pixel, so edges that fall between pixels are smooth. At the menu bar's 36 px (18 pt at
 * 2x) each cell is exactly 4 px, so every edge is crisp.
 */
export function logoTemplatePixels(size: number): Buffer {
  const k = size / 32;
  const cells = logoCells().map(([x, y, s]) => [x * k, y * k, (x + s) * k, (y + s) * k]);
  const pixels = Buffer.alloc(size * size * 4);
  const n = 4;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    let covered = 0;
    for (let sy = 0; sy < n; sy++) for (let sx = 0; sx < n; sx++) {
      const u = x + (sx + 0.5) / n, v = y + (sy + 0.5) / n;
      if (cells.some(([x0, y0, x1, y1]) => u >= x0 && u < x1 && v >= y0 && v < y1)) covered++;
    }
    pixels.writeUInt32BE(Math.round((255 * covered) / (n * n)), (y * size + x) * 4); // BGRA: black, alpha last
  }
  return pixels;
}
