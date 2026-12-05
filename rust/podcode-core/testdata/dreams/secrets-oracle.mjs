// ACH-274: derive the private patterns from the TypeScript source, never hand-maintain copies.
import fs from 'node:fs';
import vm from 'node:vm';
const source = fs.readFileSync('server/agentHome.ts','utf8');
const body = source.slice(source.indexOf("const START ="), source.indexOf('/** Share of a word'));
const code = body.replace(': RegExp[]', '');
const patterns = vm.runInNewContext(`${code}\nSECRET_PATTERNS.map(r=>({source:r.source,flags:r.flags}))`);
const text = JSON.stringify(patterns,null,2)+'\n';
const file='rust/podcode-core/src/dreams/secret-patterns.json';
if(process.argv.includes('--check')){if(fs.readFileSync(file,'utf8')!==text)throw Error('Secret patterns differ from TS');}
else fs.writeFileSync(file,text);
