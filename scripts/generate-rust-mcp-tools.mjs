// ACH-512: normalize the authoritative catalog; no server, SDK or Zod bootstrap is needed.
import fs from 'node:fs';
import { CATALOG, catalogText, readCatalog } from '../rust/podcode-mcp/scripts/catalog.mjs';

if (process.argv.slice(2).some(arg => arg !== '--check')) throw Error('usage: node scripts/generate-rust-mcp-tools.mjs [--check]');
const catalog = readCatalog();
const text = catalogText(catalog);
if (process.argv.includes('--check')) {
  if (fs.readFileSync(CATALOG, 'utf8') !== text) throw Error('tools.json is not canonical; run scripts/generate-rust-mcp-tools.mjs');
} else {
  fs.writeFileSync(CATALOG, text);
}
console.log(`validated ${catalog.tools.length} tools: ordinary, eyes, executive and executiveEyes (authoritative tools.json)`);
