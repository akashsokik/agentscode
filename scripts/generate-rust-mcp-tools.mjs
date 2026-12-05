// ACH-267: source the Rust MCP tool catalog from each real TS registration variant.
import fs from 'node:fs';
import { toJSONSchema } from 'zod';
import { createCommsMcpServer } from '../server/comms/tools.ts';

const variants = {
  ordinary: createCommsMcpServer(async () => ({})),
  eyes: createCommsMcpServer(async () => ({}), { eyes: true }),
  executive: createCommsMcpServer(async () => ({}), { executive: true }),
  executiveEyes: createCommsMcpServer(async () => ({}), { executive: true, eyes: true }),
};
const names = [...new Set(Object.values(variants).flatMap(server => Object.keys(server._registeredTools)))].sort();
function normalizeSchema(schema) {
  if (Array.isArray(schema)) return schema.map(normalizeSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out = Object.fromEntries(Object.entries(schema).map(([key, value]) => [key, normalizeSchema(value)]));
  if (out.$schema) out.$schema = 'http://json-schema.org/draft-07/schema#';
  if (out.type === 'object') {
    out.properties ??= {};
    out.required = (out.required ?? []).filter(key => schema.properties?.[key]?.default === undefined);
    if (!out.required.length) delete out.required;
    delete out.additionalProperties;
  }
  if (out.type === 'array' && out.items?.type === 'object' && Array.isArray(out.items.required)) {
    out.items.required = out.items.required.filter(key => schema.items?.properties?.[key]?.default === undefined);
    if (!out.items.required.length) delete out.items.required;
  }
  for (const [key, value] of Object.entries(out.properties ?? {})) {
    const source = schema.properties?.[key];
    if (value.type === 'object' && Array.isArray(value.required)) {
      value.required = value.required.filter(child => source?.properties?.[child]?.default === undefined);
      if (!value.required.length) delete value.required;
    }
    if (value.type === 'array' && value.items?.type === 'object' && Array.isArray(value.items.required)) {
      value.items.required = value.items.required.filter(child => source?.items?.properties?.[child]?.default === undefined);
      if (!value.items.required.length) delete value.items.required;
    }
  }
  return out;
}
const tools = names.map(name => {
  const entries = Object.fromEntries(Object.entries(variants).map(([variant, server]) => [variant, server._registeredTools[name]]));
  const entry = entries.ordinary ?? entries.eyes ?? entries.executive;
  return {
    name,
    description: entry.description ?? null,
    inputSchema: normalizeSchema(toJSONSchema(entry.inputSchema, { unrepresentable: 'any' })),
    annotations: entry.annotations ?? null,
    execution: entry.execution ?? null,
    variants: Object.fromEntries(Object.entries(entries).map(([variant, value]) => [variant, Boolean(value)])),
  };
});
fs.writeFileSync('rust/podcode-mcp/tools.json', JSON.stringify({ tools }, null, 2) + '\n');
console.log(`generated ${tools.length} tools from ordinary, eyes and executive registries`);
