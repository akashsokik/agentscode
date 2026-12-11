// ACH-512: compare the compiled Rust catalog with the authoritative contract for all four variants.
import { readCatalog, VARIANTS } from './catalog.mjs';
import { assertListing, launchConfig, withClient } from './client.mjs';

const catalog = readCatalog();
for (const variant of Object.keys(VARIANTS)) {
  // Listing tools must not need a backend. Port 1 is never contacted by this check.
  await withClient(`schema-${variant}`, launchConfig(variant, 'http://127.0.0.1:1/api/comms', 'schema-fixture'),
    client => assertListing(client, catalog, variant));
}
console.log(`schema equality: ${catalog.tools.length} tools; all four live Rust registration variants match tools.json`);
