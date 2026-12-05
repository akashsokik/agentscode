// Compare every Rust tool variant against each matching runtime TS registry, including names and metadata.
import fs from 'node:fs';
import { toJSONSchema } from 'zod';
import { createCommsMcpServer } from '../../../server/comms/tools.ts';
const variants = {
  ordinary: createCommsMcpServer(async () => ({})),
  eyes: createCommsMcpServer(async () => ({}), { eyes: true }),
  executive: createCommsMcpServer(async () => ({}), { executive: true }),
  executiveEyes: createCommsMcpServer(async () => ({}), { executive: true, eyes: true }),
};
const stable = value => Array.isArray(value) ? value.map(stable) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;
function normalizeSchema(schema) {
  if (Array.isArray(schema)) return schema.map(normalizeSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out = Object.fromEntries(Object.entries(schema).map(([key, value]) => [key, normalizeSchema(value)]));
  if (out.$schema) out.$schema = 'http://json-schema.org/draft-07/schema#';
  if (out.type === 'object') { delete out.additionalProperties; out.required=(out.required??[]).filter(key=>schema.properties?.[key]?.default===undefined);if(!out.required.length)delete out.required; }
  if (out.type === 'array' && out.items?.type === 'object') { out.items.required=(out.items.required??[]).filter(key=>schema.items?.properties?.[key]?.default===undefined);if(!out.items.required.length)delete out.items.required; }
  for(const [key,value] of Object.entries(out.properties??[])){const source=schema.properties?.[key];if(value.type==='object'&&Array.isArray(value.required)){value.required=value.required.filter(child=>source?.properties?.[child]?.default===undefined);if(!value.required.length)delete value.required;}if(value.type==='array'&&value.items?.type==='object'){value.items.required=(value.items.required??[]).filter(child=>source?.items?.properties?.[child]?.default===undefined);if(!value.items.required.length)delete value.items.required;}}
  return out;
}
const expected = JSON.parse(fs.readFileSync(new URL('../tools.json', import.meta.url), 'utf8')).tools;
const registryNames = new Set(Object.values(variants).flatMap(server => Object.keys(server._registeredTools)));
if (registryNames.size !== expected.length) throw Error(`union count ${registryNames.size} != manifest ${expected.length}`);
for (const tool of expected) {
  for (const [variant, server] of Object.entries(variants)) {
    const ts = server._registeredTools[tool.name];
    if (Boolean(ts) !== Boolean(tool.variants[variant])) throw Error(`${tool.name} ${variant} registration differs`);
    if (!ts) continue;
    const actual = {name:tool.name,description:ts.description??null,inputSchema:normalizeSchema(toJSONSchema(ts.inputSchema,{unrepresentable:'any'})),annotations:ts.annotations??null,execution:ts.execution??null};
    const stored = {name:tool.name,description:tool.description,inputSchema:tool.inputSchema,annotations:tool.annotations,execution:tool.execution};
    if(JSON.stringify(stable(actual))!==JSON.stringify(stable(stored))) throw Error(`${tool.name} ${variant} schema/metadata differs`);
  }
}
console.log(`schema equality: ${registryNames.size} tool union; ordinary/eyes/executive/executive+eyes registrations and schemas match`);
