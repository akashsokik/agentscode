// ACH-240 draw cost (ACH-D200): the app's own painters (web/ui/HalftoneBackground.tsx) on a canvas at
// the largest size the background draws, ORB_MAX_PX square at 2x, as on a large window. 90 frames each.
import { asciiPainter, orbPainter } from '../../../../web/ui/HalftoneBackground.tsx';
import { BACKGROUND_FADE, ORB_MAX_PX } from '../../../../web/orb.ts';

const result: Record<string, number> = {};
for (const [name, paint] of [['orb', orbPainter()], ['ascii', asciiPainter(() => 'ui-monospace, monospace')]] as const) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = ORB_MAX_PX * 2;
  document.body.appendChild(canvas);
  const ctx = canvas.getContext('2d')!;
  ctx.setTransform(2, 0, 0, 2, 0, 0);
  for (let i = 0; i < 10; i++) paint(ctx, ORB_MAX_PX, ORB_MAX_PX, i / 15, '#e6e6e6', BACKGROUND_FADE[name].dark);
  const began = performance.now();
  for (let i = 0; i < 90; i++) {
    ctx.clearRect(0, 0, ORB_MAX_PX, ORB_MAX_PX);
    paint(ctx, ORB_MAX_PX, ORB_MAX_PX, 8 + i / 15, '#e6e6e6', BACKGROUND_FADE[name].dark);
  }
  ctx.getImageData(0, 0, 1, 1); // wait for the drawing to finish
  result[name] = +((performance.now() - began) / 90).toFixed(2);
}
(window as unknown as { __bench: typeof result }).__bench = result;
