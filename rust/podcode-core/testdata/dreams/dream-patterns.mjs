import fs from 'node:fs';import vm from 'node:vm';
const text=fs.readFileSync('server/dream.ts','utf8');
const names=['CORRECTION_START','CORRECTION_ANYWHERE','PREFERENCE','APPROVAL','DOUBT','OPEN_QUESTION'];
const out=Object.fromEntries(names.map(name=>{const line=text.split('\n').find(l=>l.startsWith(`const ${name} =`));const r=vm.runInNewContext(line+`\n${name}`);return[name,r.source];}));
const data=JSON.stringify(out,null,2)+'\n',file='rust/podcode-core/src/dreams/dream-patterns.json';
if(process.argv.includes('--check')){if(fs.readFileSync(file,'utf8')!==data)throw Error('Dream patterns changed');}else fs.writeFileSync(file,data);
