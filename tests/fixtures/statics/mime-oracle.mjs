// ACH-456: pin the installed Express/send MIME headers, including charsets and obscure extensions.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const mime = require('mime-types');
export const headers = () => Object.fromEntries(Object.keys(mime.types).sort().map(ext => [ext, mime.contentType(ext)]));
if (process.argv[1] === import.meta.filename) fs.writeFileSync(path.join(import.meta.dirname, 'mime.json'), JSON.stringify(headers(), null, 2) + '\n');
