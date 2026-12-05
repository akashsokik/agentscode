// Run from the repository root: node --import ./tests/isolate.ts rust/podcode-core/testdata/dreams/oracle.mjs [--check]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {syncBuiltinESMExports} from 'node:module';
import {AgentHomes,parseMemory,renderMemory,looksSecret,reservedHomeFile,checkEntry} from '../../../../server/agentHome.ts';
import {ProfileStore,parseProfile,renderProfile,sameFact,findPromotions} from '../../../../server/userProfile.ts';
import {distinctive} from '../../../../server/dream.ts';
const root=fs.mkdtempSync(path.join(os.tmpdir(),'ach274-oracle-'));
const realUUID=crypto.randomUUID, realNow=Date.now;
let seq=0;crypto.randomUUID=()=>`${(++seq).toString(16).padStart(8,'0')}-0000-4000-8000-000000000000`;syncBuiltinESMExports();Date.now=()=>1762346533123;
const agent={id:'agent-a',name:'Ada',instructions:' Be precise.\n '};
const entries=[{id:'11111111',text:'# Heading',why:'Keep the source.',createdAt:1762346533000,dreamId:'dream-1'},{id:'22222222',text:'Why: literal',createdAt:0},{id:'33333333',text:'\\ path',createdAt:-1000}];
const corpus=['Use the staging database for migrations.','Staging uses Zx9Qw8Er7Ty6Ui5Op4As3Df2Gh1Jk0Lz as its key','DB_PASSWORD=hunter2hunter2','OPENAI_API_KEY=abcdef123456','API_KEY={abc123def456}','API_KEY=<abc123def456>','API_KEY=%abc123def%x','password: keychain42pass','api_key: process.env.OPENAI_API_KEY','The password is stored in the macOS keychain','API_KEY={{ api_key }}','OPENAI_API_KEY=<your-key>','API_KEY=~/.secrets/key','password: stored in the keychain','password: keychain item PodCode','-----BEGIN OPENSSH PRIVATE KEY-----','Use useComposerImagesWithUploaderAndKey2 for both composers','https://user:pass123@localhost','DB_PASSWORD=$MY_KEY','DB_PASSWORD=$MY_KEY!literal','API_KEY=env.NAME','API_KEY=env.NAME!literal','API_KEY=/etc/app/key','API_KEY=/hunter2hunter2','The password is hunter2hunter2','sk-ant-abcdefghijklmnopqrstuvwxyz123456'];
function checked(text,why){try{return{ok:checkEntry(text,why)}}catch(e){return{error:{status:e.status,message:e.message}}}}
try{
 const homes=new AgentHomes(path.join(root,'agents'));homes.ensure(agent);
 const operations=[];
 const add=homes.remember(agent,'Use tabs.','User asked.');operations.push(add);
 operations.push(homes.remember(agent,'Use tabs.','Ignored.'));
 const second=homes.remember(agent,'Keep replies brief.');operations.push(second);
 operations.push(homes.update(agent,add.entry.id,'Use tabs for indentation.',undefined,'dream-2'));
 operations.push(homes.merge(agent,[add.entry.id,second.entry.id],'Use tabs and brief replies.','Keep both.','dream-3'));
 const memory=homes.memoryText(agent);
 const profile=new ProfileStore(root);
 const profileOps=[];profileOps.push(profile.add('Use tabs.','User said.',{agentId:'agent-a',from:'Ada',dreamId:'dream-3'}));
 const p=profile.propose({kind:'inference',text:'Use concise answers.',why:'Repeated preference.',agentId:'agent-a',from:' Ada\n ',dreamId:'dream-4'});profileOps.push(p);
 profileOps.push(profile.decide(p.id,'reject'));
 const pairs=[['Always use tabs','Never use tabs'],['Use concise answers','Prefer concise answers'],['Keep detailed comments','Keep detailed examples'],['Use pnpm','Use npm'],['Keep logs in server/log.ts','The server/log.ts logs are kept']];
 const profileEntries=entries.map((e,i)=>({...e,agentId:'agent-a',from:i?'Ada':'From: literal'}));
 const out={agent,entries,memoryRendered:renderMemory(agent.name,entries),memoryParsed:parseMemory(renderMemory(agent.name,entries)),profileRendered:renderProfile(profileEntries),profileParsed:parseProfile(renderProfile(profileEntries)),corpus:corpus.map(text=>({text,secret:looksSecret(text)})),reserved:['memory.md.tmp','MEMORY.MD','workspace/soul.md','.dream.lock','history/x','.handoff.json','dreaming.state','dreams.md','memory.md/child'].map(path=>({path,value:reservedHomeFile(path)})),checked:[['  a\u00a0b\ufeffc  ','why\n now'],['a'.repeat(999)+'\ud83d\ude80',''],['Keep examples',null],['password=hunter123',''],[23,{}]].map(([text,why])=>({text,why,...checked(text,why)})),pairs:pairs.map(([a,b])=>({a,b,same:sameFact(a,b)})),words:pairs.flat().map(text=>({text,words:distinctive(text).map(w=>({key:[...w.key].sort(),forms:[...w.forms].sort()}))})),operations,memory,profileOps,user:fs.readFileSync(path.join(root,'user.md'),'utf8'),proposals:fs.readFileSync(path.join(root,'user.proposals.json'),'utf8')};
 const text=JSON.stringify(out,null,2)+'\n',file='rust/podcode-core/testdata/dreams/cases.json';
 if(process.argv.includes('--check')){if(fs.readFileSync(file,'utf8')!==text)throw Error('TS oracle changed');}else fs.writeFileSync(file,text);
}finally{crypto.randomUUID=realUUID;syncBuiltinESMExports();Date.now=realNow;fs.rmSync(root,{recursive:true,force:true});}
