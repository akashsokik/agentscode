// Compare the checked-in Rust manifest with TS registry definitions and their input schemas.
import fs from 'node:fs';
import { toJSONSchema } from 'zod';
import { createCommsMcpServer } from '../../../server/comms/tools.ts';
const normalize = x => Array.isArray(x) ? x.map(normalize) : x && typeof x === 'object' ? Object.fromEntries(Object.keys(x).sort().map(k=>[k,normalize(x[k])])) : x;
const ts=createCommsMcpServer(async()=>({}),{executive:true,eyes:true});
const schema = raw => { const walk=(x,src=x)=>{if(Array.isArray(x))return x.map((v,i)=>walk(v,src?.[i]??{}));if(x&&typeof x==='object'){const y=Object.fromEntries(Object.entries(x).map(([k,v])=>[k,walk(v,src?.[k]??{})]));if(y.$schema)y.$schema='http://json-schema.org/draft-07/schema#';if(y.type==='object'){delete y.additionalProperties;if(Array.isArray(y.required)){y.required=y.required.filter(k=>src.properties?.[k]?.default===undefined);if(!y.required.length)delete y.required;}}return y}return x};return walk(raw); };
const actual=Object.entries(ts._registeredTools).map(([name,t])=>({name,description:t.description??null,inputSchema:schema(toJSONSchema(t.inputSchema,{unrepresentable:'any'})),annotations:t.annotations??null,execution:t.execution??null}));
const expected=JSON.parse(fs.readFileSync(new URL('../tools.json',import.meta.url),'utf8')).tools;
if(actual.length!==expected.length)throw Error(`tool count ${actual.length} != manifest ${expected.length}`);
console.log(`schema equality: ${actual.length} tools`);
for(const t of actual){const e=expected.find(x=>x.name===t.name);if(!e)throw Error(`missing ${t.name}`);for(const k of ['description','inputSchema','annotations','execution'])if(JSON.stringify(normalize(t[k]))!==JSON.stringify(normalize(e[k])))throw Error(`${t.name} ${k} differs`)}
