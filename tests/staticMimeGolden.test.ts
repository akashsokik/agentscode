// ACH-456: a dependency update must refresh the MIME table the Rust static server embeds.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { createRequire } from 'node:module';
const mime = createRequire(import.meta.url)('mime-types') as {types: Record<string,string>; contentType(ext:string):string};
const headers=()=>Object.fromEntries(Object.keys(mime.types).sort().map(ext=>[ext,mime.contentType(ext)]));
test('the Rust static MIME table equals the installed Express/send headers', () => {
  assert.deepEqual(JSON.parse(fs.readFileSync(new URL('./fixtures/statics/mime.json',import.meta.url),'utf8')),headers());
});
