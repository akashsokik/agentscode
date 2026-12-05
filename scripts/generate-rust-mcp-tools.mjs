// ACH-267: take tool descriptions, Zod schemas and annotations from the TS registry itself.
import fs from 'node:fs';
import { toJSONSchema } from 'zod';
import { createCommsMcpServer } from '../server/comms/tools.ts';
const server = createCommsMcpServer(async () => ({}), { executive: true, eyes: true });
function normalizeSchema(schema) {
  if (Array.isArray(schema)) return schema.map(normalizeSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out = Object.fromEntries(Object.entries(schema).map(([k,v])=>[k,normalizeSchema(v)]));
  if (out.$schema) out.$schema='http://json-schema.org/draft-07/schema#';
  if (out.type === 'object') { out.properties ??= {}; out.required=(out.required ?? []).filter(key=>!((schema.properties?.[key]?.default !== undefined))); if (!out.required.length) delete out.required; delete out.additionalProperties; }
  for (const [key,value] of Object.entries(out.properties ?? {})) { if (Array.isArray(value.type) && value.type.includes('null')) value.type=value.type.filter(x=>x!=='null').length===1?value.type.filter(x=>x!=='null')[0]:value.type.filter(x=>x!=='null');  }
  if (out.type === 'array' && out.items?.type === 'object' && Array.isArray(out.items.required)) { const srcItems=schema.items; out.items.required=out.items.required.filter(k=>srcItems?.properties?.[k]?.default===undefined); if(!out.items.required.length)delete out.items.required; }
  for (const [key,value] of Object.entries(out.properties ?? {})) { const source=schema.properties?.[key]; if(source?.default!==undefined && value.type==='object' && Array.isArray(value.required)){ value.required=value.required.filter(k=>source.properties?.[k]?.default===undefined); if(!value.required.length)delete value.required; } if(value.type==='array' && value.items?.type==='object' && Array.isArray(value.items.required)){const srcItems=source?.items;value.items.required=value.items.required.filter(k=>srcItems?.properties?.[k]?.default===undefined);if(!value.items.required.length)delete value.items.required;} }
  if (out.type === 'array' && out.items?.type === 'object' && Array.isArray(out.items.required)) { const srcItems=schema.items; out.items.required=out.items.required.filter(k=>srcItems?.properties?.[k]?.default===undefined); if(!out.items.required.length)delete out.items.required; }
  for (const [key,value] of Object.entries(out.properties ?? {})) { const source=schema.properties?.[key]; if(source?.default!==undefined && value.type==='object' && Array.isArray(value.required)){ value.required=value.required.filter(k=>source.properties?.[k]?.default===undefined); if(!value.required.length)delete value.required; } if(value.type==='array' && value.items?.type==='object' && Array.isArray(value.items.required)){const srcItems=source?.items;value.items.required=value.items.required.filter(k=>srcItems?.properties?.[k]?.default===undefined);if(!value.items.required.length)delete value.items.required;} }
  if (out.type === 'array' && out.items?.type === 'object' && Array.isArray(out.items.required)) { const srcItems=schema.items; out.items.required=out.items.required.filter(k=>srcItems?.properties?.[k]?.default===undefined); if(!out.items.required.length)delete out.items.required; }
  for (const [key,value] of Object.entries(out.properties ?? {})) { const source=schema.properties?.[key]; if(source?.default!==undefined && value.type==='object' && Array.isArray(value.required)){ value.required=value.required.filter(k=>source.properties?.[k]?.default===undefined); if(!value.required.length)delete value.required; } if(value.type==='array' && value.items?.type==='object' && Array.isArray(value.items.required)){const srcItems=source?.items;value.items.required=value.items.required.filter(k=>srcItems?.properties?.[k]?.default===undefined);if(!value.items.required.length)delete value.items.required;} }
  return out;
}
const tools = Object.entries(server._registeredTools).map(([name, entry]) => ({
  name,
  description: entry.description ?? null,
  inputSchema: normalizeSchema(toJSONSchema(entry.inputSchema, { unrepresentable: 'any' })),
  annotations: entry.annotations ?? null,
  execution: entry.execution ?? null,
  executive: ['create_agent','update_agent','new_session','stop_agent','create_channel','update_channel','ask_user','read_transcript','list_issues','add_issue','update_issue','complete_issue','list_routines','propose_routine','take_action','list_goals','add_goal','update_goal','complete_goal'].includes(name),
  eyes: ['gh_prs','gh_pr','gh_runs','gh_run','gh_issues','app_screenshot','run_check','review_sandbox'].includes(name),
}));
fs.writeFileSync('rust/podcode-mcp/tools.json', JSON.stringify({tools}, null, 2) + '\n');
console.log(`generated ${tools.length} tools`);
