// Renders frame.html to frame.png at 1280x800: the Mac mini tab's frame in the demo (made-up page).
// node docs/demos/ACH-96/capture/frame.mjs   (Chrome headless on CDP_PORT, default 9396)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect } from './cdp.mjs';
const here = path.dirname(fileURLToPath(import.meta.url));
const page = await connect(Number(process.env.CDP_PORT ?? 9396));
await page.viewport(1280, 800, 1);
await page.goto('data:text/html;base64,' + fs.readFileSync(path.join(here, 'frame.html')).toString('base64'), 400);
await page.shot(path.join(here, 'frame.png'));
await page.close();
console.log('frame.png');
process.exit(0);
