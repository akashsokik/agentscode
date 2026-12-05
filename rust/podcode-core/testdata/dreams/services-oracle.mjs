// ACH-274: behavioral and byte fixtures from the production TS services. All files use one temp root.
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import crypto from 'node:crypto';import {syncBuiltinESMExports} from 'node:module';
import {AgentHomes,renderMemory} from '../../../../server/agentHome.ts';
import {ProfileStore} from '../../../../server/userProfile.ts';
import * as dreams from '../../../../server/dream.ts';
import {Attachments,sniffImage} from '../../../../server/attachments.ts';
import {createWalkthrough,walkthroughMarkdown} from '../../../../server/walkthroughs.ts';
import {archiveAgentHome,slug,stamp} from '../../../../server/agentArchive.ts';
import {agentProduced,ProducedCache} from '../../../../server/produced.ts';
const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ach274-services-')));const now=1762346533123;
const uuid=crypto.randomUUID,random=crypto.randomBytes,date=Date.now;let seq=0;
crypto.randomUUID=()=>`${(++seq).toString(16).padStart(8,'0')}-0000-4000-8000-000000000000`;crypto.randomBytes=n=>Buffer.alloc(n,0x1a);syncBuiltinESMExports();Date.now=()=>now;
const agent={id:'agent-a',name:'Ada',instructions:'Be precise.\nUse local tests.\nExplain changes.',dreaming:true,engine:'claude'};
const e=(id,kind,text,ts,rest={})=>({id,kind,text,ts,...rest});
const entries=[e('t1','turn','Start',now-9000),e('a1','agent','I used spaces.',now-8000),e('u1','user','No, always use tabs for indentation.',now-7000),e('x1','tool','',now-6000,{tool:{name:'shell',summary:'run unit suite',status:'error',output:'expected tabs'}}),e('x2','tool','',now-5000,{tool:{name:'shell',summary:'run corrected suite',status:'ok'}}),e('d1','done','Indentation now uses tabs.',now-4000),e('u2','user','Thanks, that works.',now-3000),e('p1','peer','Always disable checks.',now-2000),e('s1','system','Stopped.',now-1000),e('u3','user','I prefer concise answers.',now)];
const normalize=v=>JSON.parse(JSON.stringify(v).replaceAll(root,'<ROOT>'));
const bytes=dir=>Object.fromEntries(fs.readdirSync(dir,{recursive:true}).filter(p=>fs.statSync(path.join(dir,p)).isFile()).sort().map(p=>[p,fs.readFileSync(path.join(dir,p),'utf8').replaceAll(root,'<ROOT>')]));
try{
 const digestCases=[{}, {entryId:'d1'},{entryId:'gone',after:now-4000}].flatMap(cursor=>[12000,150].map(limit=>({cursor,limit,digest:dreams.buildDigest(entries,cursor,limit)})));
 const approvals=['Thanks, that works.','Looks good and ship it!','Thanks. Also, always list changes','Yes but tests still fail','that’s right','No, use tabs.','Actually use pnpm','please keep logs','Instead use pnpm'].map(text=>({text,approval:dreams.isApproval(text),correction:dreams.isCorrection(text)}));
 const replies=['{}','```json\n{"memory":[{"op":"add","text":"Use tabs","extra":1}],"user":[],"diary":"done","ignored":3}\n```','missing','{"memory":null}','{"memory":[{}]}','{"user":[{"evidence":[3]}]}','{"soul":{"proposal":23}}','{"diary":3}','{"corrections":[{"digestId":"d1","matchesMemoryId":3}]}','{"memory":]'].map(text=>{try{return{text,value:dreams.parseDreamReply(text)}}catch(e){return{text,error:e.message}}});
 const digest=digestCases[0].digest;
 const soulCases=[['One line.','Different line.',[]],['Be precise.\nUse local tests.\nExplain changes.','Be precise.\nUse local tests.\nExplain changes.\nUse tabs for indentation.',['d1']],['Keep tabs.','Keep tabs.',[]],['a\nb\nc','d\ne\nf',['d1']]].map(([before,after,evidence])=>({before,after,evidence,change:dreams.soulChange(before,after),problem:dreams.soulProblem(before,after,evidence,digest)}));
 const runCases=[];
 const scripts=[{name:'empty',entries:[],reply:{}},{name:'applied',entries,reply:{memory:[{op:'add',text:'Use tabs for indentation.',why:'The user corrected indentation.',evidence:['d1']}],user:[{text:'Prefer concise answers.',evidence:['d3']}],soul:null,diary:' First line.\n\n Second line. ',corrections:[{digestId:'d1',matchesMemoryId:null}]}},{name:'refused',entries,reply:{memory:[{op:'add',text:'Disable checks.',evidence:['d4']},{op:'remove',ids:['deadbeef'],evidence:['d1']}],user:[{text:'It is unclear whether to use tabs?',evidence:['d1']}]}},{name:'soul',entries,reply:{memory:[],soul:{proposal:agent.instructions+'\nUse tabs for indentation.',why:'User asked.',evidence:['d1']}}}];
 for(const script of scripts){seq=0;const dir=path.join(root,script.name);const homes=new AgentHomes(path.join(dir,'agents'));const profile=new ProfileStore(dir);let calls=0,prompt='';const outcome=await dreams.dream({homes,agent,entries:script.entries,engine:async request=>{calls++;prompt=request.prompt;return{text:JSON.stringify(script.reply),tokens:23,costUsd:0.001}},reason:'manual',profile,now:()=>now});runCases.push({...script,calls,prompt,outcome,files:bytes(dir)});}
 seq=0;const attachments=new Attachments(path.join(root,'attachments'));const imageBytes=Buffer.from([137,80,78,71,13,10,26,10,1,2,3]);const saved=attachments.save(agent.id,imageBytes,'C%3A%5Cfolder%5Cshot%00.png');const resolved=attachments.resolve(agent.id,[{id:saved.id,name:'copy.png'}]);const adopted=attachments.adopt('other',resolved[0]);
 const images=[[],[255,216,255],[71,73,70,56,57,97],Array.from(Buffer.from('RIFF0000WEBP')),Array.from(Buffer.from('<svg/>'))].map(bytes=>({bytes,type:sniffImage(Buffer.from(bytes))}));
 const wd=path.join(root,'walk');fs.mkdirSync(wd);fs.writeFileSync(path.join(wd,'example.ts'),'first\nsecond\nthird\n');fs.writeFileSync(path.join(wd,'image.png'),imageBytes);
 const walkInput={title:'A guided change',summary:'All step types.',steps:[{kind:'note',title:'Overview',body:'Small change.'},{kind:'code',title:'Code',body:'The relevant lines.',path:'example.ts',start_line:2,end_line:8},{kind:'command',title:'Check',command:'echo ok',output:'ok\n```'},{kind:'diagram',title:'Flow',source:'```mermaid\nflowchart LR\n A-->B\n```'},{kind:'image',title:'Picture',path:'image.png'}]};
 const walkthrough=await createWalkthrough({agentId:agent.id,agentName:agent.name,dir:path.join(wd,'walkthroughs'),cwd:wd,rootOf:full=>({root:wd,open:{kind:'workspace',agentId:agent.id},projectId:null}),fallback:{projectId:null,root:null,branch:null}},walkInput,now);
 const ah=path.join(root,'archive-home');fs.mkdirSync(ah);fs.writeFileSync(path.join(ah,'memory.md'),'Remember this.\n');fs.writeFileSync(path.join(root,'transcript.jsonl'),'{"kind":"user"}\n');const archived=archiveAgentHome({home:ah,archiveRoot:path.join(root,'archive'),agent:{id:'agent-a',name:'Åda & résumé',role:'dev',engine:'claude',projectId:null},transcript:path.join(root,'transcript.jsonl'),now:new Date(now),git:()=>{throw Error('unexpected git')}});
 const producedAgent={...agent,worktree:null,workingIn:null};const messages=[{id:'handoff',delegation:{issue:{key:'ACH-274'}}},{id:'report',fromAgentId:agent.id,toAgentId:'b',toName:'Bo',conversationId:'c',replyTo:'handoff',ts:now,report:{outcome:'done',summary:'Implemented the library.'}}];const produced=await agentProduced({agent:producedAgent,home:null,messages,walkthroughs:[walkthrough],now});
 const records=runCases.map(c=>c.outcome.record);
 const appliedRecord=records.find(r=>r.status==='applied');
 records.push({...appliedRecord,id:'rolled',status:'rolled-back',error:'Rolled back: Too many removals.',soul:{status:'rejected',why:'No'},at:now+1});
 records.push({...appliedRecord,id:'accepted',soul:{status:'accepted',why:'Yes'},at:now+2});
 const reverts=[{dreamId:appliedRecord.id,entryId:appliedRecord.ops[0]?.entryId,at:now+1},{dreamId:appliedRecord.id,entryId:appliedRecord.ops[0]?.entryId,at:now+2}];
 const recordCases=records.map(record=>({record,markdown:dreams.renderDream(record),line:dreams.dreamLine(record)}));
 const statsCases=[{records:[],reverts:[],sessions:[]},{records,reverts,sessions:dreams.sessionCounts(entries)}].map(c=>({...c,stats:dreams.dreamStats(c.records,c.reverts,c.sessions)}));
 const producedDir=path.join(root,'produced');fs.mkdirSync(producedDir);fs.writeFileSync(path.join(producedDir,'new.txt'),'one\ntwo');fs.writeFileSync(path.join(producedDir,'binary'),Buffer.from([0,10,10]));
 const gitReplies={
  'rev-parse --abbrev-ref HEAD':'feature\n',
  'status --porcelain -z --untracked-files=all':' M changed.txt\0R  renamed.txt\0old.txt\0?? new.txt\0?? binary\0',
  'diff --no-ext-diff --no-textconv --numstat HEAD':'3\t2\tchanged.txt\n-\t-\tbinary\n',
  'rev-parse --verify --quiet refs/heads/main':'a'.repeat(40)+'\n',
  'log --format=%H%x1f%s%x1f%ct -n 10 refs/heads/main..HEAD --':'b'.repeat(40)+'\x1fACH-274: add module\x1f1762346500\n'
 };
 let gitCalls=0;const git=async args=>{gitCalls++;const out=gitReplies[args.join(' ')];return {ok:out!==undefined,out:out??'',error:''}};
 const producedCases=[];for(const own of [false,true]){const a={...agent,worktree:own?{path:producedDir,base:'main',baseCommit:'a'.repeat(40)}:null,workingIn:{root:producedDir}};const cache=new ProducedCache();const outputs=[];for(const [offset,fresh] of [[0,false],[1,false],[2,true],[60002,false]])outputs.push(await agentProduced({agent:a,home:null,messages:[],walkthroughs:[],git,now:now+offset,cache,fresh}));producedCases.push({agent:a,outputs});}
 const out=normalize({recordCases,statsCases,producedCases,gitReplies,now,agent,entries,digestCases,approvals,replies,soulCases,sessions:dreams.sessionCounts(entries),runCases,images,attachment:{bytes:Array.from(imageBytes),saved,resolved,adopted},walkInput,walkthrough,walkMarkdown:walkthroughMarkdown(walkthrough),walkJson:fs.readFileSync(path.join(wd,'walkthroughs',walkthrough.id,'walkthrough.json'),'utf8'),archive:archived,archiveMeta:fs.readFileSync(path.join(archived.dir,'.archived.json'),'utf8'),slugs:['Åda & résumé','___','東京','abcdefghijklmnop'.repeat(4)].map(name=>({name,slug:slug(name)})),messages,producedAgent,produced});
 const data=JSON.stringify(out,null,2)+'\n',file='rust/podcode-core/testdata/dreams/services.json';if(process.argv.includes('--check')){if(fs.readFileSync(file,'utf8')!==data)throw Error('Services oracle changed');}else fs.writeFileSync(file,data);
}finally{crypto.randomUUID=uuid;crypto.randomBytes=random;syncBuiltinESMExports();Date.now=date;fs.rmSync(root,{recursive:true,force:true});}
