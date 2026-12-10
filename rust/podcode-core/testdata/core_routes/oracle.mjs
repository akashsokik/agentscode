// ACH-275: run the actual TS methods with injected IO. No Manager construction, servers, CLIs,
// provider credentials or live homes. Node's built-in TS stripper keeps this independent of tsc.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {routeCases} from './routes-oracle.mjs';
import {skillCases} from './skills-oracle.mjs';
import { stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';
import { DEFAULT_SETTINGS } from '../../../../shared/types.ts';
import { ASK_FIRST_KEYS, SUPER_AUTONOMY } from '../../../../shared/autonomy.ts';
import { validQuietTime } from '../../../../shared/superAgent.ts';
import { Hub } from '../../../../server/hub.ts';
import { parseFrontmatter, discoverCommands, commandBody } from '../../../../server/skills.ts';
import { withoutScriptOverrides } from '../../../../server/envHygiene.ts';
import { openuiGuide } from '../../../../server/openuiGuide.ts';

const dir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(dir, '../../../..');
const clone = x => JSON.parse(JSON.stringify(x));
const source = file => fs.readFileSync(path.join(root,file),'utf8');
const manager = stripTypeScriptTypes(source('server/manager.ts'));
class HttpError extends Error { constructor(status,message) { super(message); this.status=status; } }
function method(name, context) {
  const start = manager.indexOf(`\n  ${name}(`);
  if (start < 0) throw Error(`No method ${name}`);
  const end = manager.indexOf('\n  }',start);
  return vm.runInNewContext(`({${manager.slice(start,end+4)}}).${name}`,context);
}
const settings = [];
const current = {...clone(DEFAULT_SETTINGS), futureSetting:{retained:true}};
const patches = [{}, {unknown:'ignored'}, {superAskFirst:[]}, {superAskFirst:{forcePush:false}}, {messageLimit:0,superQuietFrom:' 9:00 ',superQuietTo:'\ufeff23:59\ufeff'}, {superQuietFrom:'\u008522:00'}, {wakeCapZeroIsUnlimited:false}];
for(const key of Object.keys(DEFAULT_SETTINGS)) for(const value of [null,false,true,0,-1,1.5,60,61,200,201,1000,1001,9007199254740991,9007199254740992,'','all','off','ask','full','22:00','9:00','24:00',{},[],['x']]) patches.push({[key]:value});
patches.push({awareness:'bad',messageLimit:-1},{shareActivity:'bad',messageLimit:-1},{superQuietFrom:'bad',superPaused:'bad'});
for (const [i,patch] of patches.entries()) {
  const deferred=[],events=[]; let saves=0;const drained=[];
  const fn=method('updateSettings',{HttpError,validQuietTime,ASK_FIRST_KEYS,SUPER_AUTONOMY,setImmediate:f=>deferred.push(f)});
  const superId=i%2?'super':null;
  const host={store:{settings:clone(current),save(){saves++;}},hub:{broadcast:e=>events.push(clone(e))},superId:()=>superId,mailbox:{drain:id=>drained.push(id)}};
  let expected;
  try{const result=fn.call(host,clone(patch));deferred.forEach(f=>f());expected={settings:clone(result),event:events[0],save:saves===1,drainSuper:drained[0]??null};}
  catch(e){expected={status:e.status??500,error:e.message};if(saves||events.length)throw Error('mutation before validation');}
  settings.push({patch,superId,expected});
}

const parts={agents:[{id:'z',extra:true},{id:'a'}],projects:[{id:'p'}],approvals:[{id:'ask'}],messages:Array.from({length:503},(_,id)=>({id})),conversations:Array.from({length:203},(_,id)=>({id})),channels:[{id:'c'}],settings:current,engines:{codex:{available:true}},models:{codex:{discovered:true}},home:'/fixture/home',platform:'darwin',profile:{file:'/fixture/user.md'},super:{version:'v1',issues:[]}};
const snapshotMethod=method('snapshot',{os:{homedir:()=>parts.home},process:{platform:parts.platform}});
const snapshot=snapshotMethod.call({refreshProjects(){},store:{agents:new Map(parts.agents.map(a=>[a.id,a])),projects:new Map(parts.projects.map(a=>[a.id,a])),messages:parts.messages,conversations:parts.conversations,settings:parts.settings},approvals:new Map(parts.approvals.map(a=>[a.id,{approval:a}])),channels:{list:()=>parts.channels},engines:parts.engines,models:parts.models,profileView:()=>parts.profile,sentSuper:()=>parts.super});

const modelSource=stripTypeScriptTypes(source('server/models.ts')).replace(/^import .*;\s*$/gm,'').replace(/^export /gm,'');
function modelFunctions(data={}, hooks={}) {
  const api=vm.runInNewContext(`(()=>{${modelSource}\n codexCatalog=async()=>data.catalog??[];codexConfigValue=k=>data.config?.[k]??null;readJson=()=>data.settings??{};runWithoutStdin=async()=>data.listed??null;run=async(_,args)=>args[0]==='--list-providers'?data.providers??null:data.lines??null;runErr=async(_,args)=>args[0]==='--list-providers'?{stdout:data.providers??null,stderr:''}:args[0]==='--provider'?data.catalogs?.[args[1]]??{stdout:null,stderr:''}:{stdout:data.lines??null,stderr:''};return {emptyModels,codexTiers,parseOrcacodeModels,parseAntigravityModels,parseOrcacodeProviders,parseOrcacodeModelList,listingProblem,discoverCodexModels,discoverClaudeModels,discoverAntigravityModels,discoverOrcacodeModels};})()`,{data,hostQuery:hooks.hostQuery,orcacodeModelValue:(p,m)=>`${p}::${m}`,query:()=>({supportedModels:()=>Promise.resolve(data.list??[]),close(){}}),os:{homedir:()=>'/fixture'},path,process:{env:hooks.env??{}},setTimeout:(_,ms)=>{hooks.deadlines?.push(ms);return 0;},clearTimeout:()=>{}});
  return api;
}
const models=[];
async function model(op,args,data,fn=op){models.push({op,args,data,expected:clone(await modelFunctions(data)[fn](...args))});}
for(const engine of ['claude','codex','orcacode','antigravity']) await model('empty',[engine],{},'emptyModels');
for(const input of ['', 'foo\nbar  1.5M ctx\nbaz 272k CTX\ninvalid extra text\nx 1e3 ctx\nz 0 ctx','a 32 ctx\nb 2.5k ctx\nc 100M ctx'])await model('orcaLines',[input],{},'parseOrcacodeModels');
for(const input of ['', 'Fetching…\ngem-high  Gemini (High)\ngem-low\tGemini (Low)\ngem-xhigh  Gemini (XHigh)\nplain  Plain\nbad single space','one-medium  Name (one) (two)\none-medium  Duplicate\none-low  Another'])await model('agyOptions',[input],{},'parseAntigravityModels');
for(const error of ['401 token secret','1401 ignored','403','unauthorised','API key abc','x-api-key xyz','DNS lookup','connection refused','timeout','other secret'])await model('problem',[error],{},'listingProblem');
for(const input of [null,'broken','[]','{}','{"providers":[{"label":"a","name":"Alpha","configured":true,"model":"m"},{"label":"b"},{"label":5}],"active":"a"}'])await model('providers',[input],{},'parseOrcacodeProviders');
const provider={id:'p',name:'Provider',configured:true};
for(const input of [null,'[]','{"models":[]}','{"models":[{"id":"a","name":"A","contextWindow":272000,"efforts":["high",2,"low"]},{"id":"b","contextWindow":1500},{"id":"c","efforts":[]},{"id":""}]}'])await model('orcaCatalog',[input,provider],{},'parseOrcacodeModelList');
for(const tier of [{},{service_tiers:[{id:'default'},{id:'priority',name:'Fast',description:'Faster'},{id:'cheap',name:''},{id:''}]}])await model('tiers',[tier],{},'codexTiers');
await model('codex',['fake'],{catalog:[{slug:'b',priority:2,supported_reasoning_levels:[{effort:'high'},{effort:'low'}]},{slug:'a',display_name:'A',priority:1,service_tiers:[{id:'priority'}]},{slug:'hidden',visibility:'hide'},{slug:''}],config:{model:'a',model_reasoning_effort:'high'}},'discoverCodexModels');
await model('codex',['fake'],{catalog:[],config:{}},'discoverCodexModels');
await model('claude',['fake'],{list:[{value:'default',description:'Sonnet · latest',resolvedModel:'account'},{value:'a',displayName:'A',description:'alpha',supportedEffortLevels:['high','low'],supportsFastMode:true},{value:'b',displayName:'B',description:'beta',supportedEffortLevels:['unknown','medium']}],settings:{model:'a',effortLevel:'high'}},'discoverClaudeModels');
await model('claude',['fake'],{list:[{value:'default',description:'Opus - latest'}],settings:{}},'discoverClaudeModels');
for(const listed of [null,'','a-low  Alpha\na-high  Alpha','a  Alpha\nb  Beta'])await model('agy',['fake'],{listed},'discoverAntigravityModels');

for(const data of [
  {providers:null,lines:'a 2k ctx\nb',settings:{provider:'p',models:{p:'a'}}},
  {providers:'broken',lines:'',settings:{provider:'',models:{}}},
  {providers:JSON.stringify({providers:[],active:null})},
  {providers:JSON.stringify({active:'a',providers:[{label:'a',name:'A',configured:true,model:'m'},{label:'b',configured:true},{label:'c',configured:false}]}),catalogs:{a:{stdout:JSON.stringify({models:[{id:'m',contextWindow:100000,efforts:['high','low']}]})},b:{stdout:null,stderr:'401 secret-key'}}},
  {providers:JSON.stringify({active:'missing',providers:[{label:'a',configured:true}]}),catalogs:{a:{stdout:'invalid',stderr:'DNS failure'}}},
])await model('orca',['fake'],data,'discoverOrcacodeModels');

// ACH-345: the real discoverClaudeModels host branch, including its exact query and failures.
const claudeHost=[];
for(const answer of [
  {ok:true,models:[{value:'sonnet',displayName:'Sonnet',description:'host model'}]},
  {ok:true,models:[]}, {ok:false,error:'Host refused.'}, {ok:true,models:{}},
  {models:[]}, {ok:false,error:17}, {ok:false,error:{message:'opaque'}},
  {ok:false,error:['one',null,'two']}, {ok:false,error:null},
]) {
  const requests=[],deadlines=[],env={HOME:'/fixture',KEEP:'yes'};
  const fn=modelFunctions({settings:{}},{env,deadlines,hostQuery:async(bin,query)=>{
    requests.push({bin,query});return answer;
  }}).discoverClaudeModels;
  let expected;
  try { expected={catalog:clone(await fn('/bin/claude','/bin/podcode-engines'))}; }
  catch(e) { expected={error:e.message}; }
  claudeHost.push({answer,env,requests,deadlines,expected});
}
// No CLI path takes the SDK fallback even if a host exists. Do not send bin:null to the host.
const fallbackCalls=[];
const claudeHostFallback=clone(await modelFunctions({list:[],settings:{}},{hostQuery:async()=>{
  fallbackCalls.push('unexpected');throw Error('host must not run');
}}).discoverClaudeModels(null,'/bin/podcode-engines'));
if(fallbackCalls.length)throw Error('Claude host ran without a CLI path');

const types=source('shared/types.ts').split('export type ServerEvent =')[1].split('// ---- requests')[0];
const eventShapes=[...types.matchAll(/\|\s*\{ type: '([^']+)';?([^}]*)\}/g)].map(([,type,body])=>({type,required:[...body.matchAll(/\b(\w+)(\?)?:/g)].filter(m=>!m[2]).map(m=>m[1])}));
const events=eventShapes.map(({type,required})=>({type,...Object.fromEntries(required.map(k=>[k,k==='id'||k==='agentId'||k==='from'||k==='to'?`${k}-fixture`:k==='entries'||k==='tabs'||k==='terminals'||k==='machines'?[]:{future:'retained'}]))}));
events.find(e=>e.type==='browserTabs').opened='tab';events.find(e=>e.type==='browserTabs').machineId='peer';
events.find(e=>e.type==='build').id=null;events.find(e=>e.type==='soulProposal').proposal=null;
const hub=new Hub();const frames={};
function socket(id,open=true){frames[id]=[];return{OPEN:1,readyState:open?1:3,on(){},send:text=>frames[id].push(JSON.parse(text))};}
hub.add(socket('local'));hub.add(socket('remote'),e=>e.type==='refs'?null:{...e,view:'remote'});hub.add(socket('closed',false));
const refs={type:'refs'},original={type:'terminals',terminals:[{id:'own'}]},local={type:'terminals',terminals:[{id:'own'},{id:'paired'}]};
hub.broadcast(original,local);hub.broadcast(refs);hub.broadcastRemote(original);hub.broadcastLocal(local);

const frontmatter=['No frontmatter','---\nname: "deploy"\ndescription: >\n  Ship it\n\n  today\nuser-invocable: false\n---\nBody\n','---\r\nname: \'a\'\r\nargument-hint: <x>\r\n---\r\n# Body','---\nno closing'];
const env={HOME:'/fixture',PODCODE_APP:'/never',AGENTSCODE_PORT:'123',PODCODE_HOME:'/fixture/data',PODCODE_NODE:'/fixture/node',KEEP:'yes'};
const appSource=stripTypeScriptTypes(source('server/app.ts'));
const healthStart=appSource.indexOf("app.get('/api/health'");
const healthText=appSource.slice(healthStart,appSource.indexOf('\n  });',healthStart)+6);
const health=[];
for(const input of [{agents:[],asking:[],queued:0,held:0,window:false,rendererError:null},{agents:[{status:'working'},{status:'waiting'},{status:'done'}],asking:['a'],queued:3,held:2,window:true,rendererError:{message:'fixture renderer failure'}}]){
  let expected;
  vm.runInNewContext(healthText,{app:{get:(_,handler)=>handler({}, {json:v=>{expected=clone(v);}})},manager:{snapshot:()=>({agents:input.agents}),queueCounts:()=>input,onlyAskingUser:()=>input.asking},auth:{windowSignedIn:()=>input.window},rendererError:()=>input.rendererError});
  health.push({input,expected});
}
const result={claudeHost,claudeHostFallback,health,routes:await routeCases(),skills:skillCases(),settingsCurrent:current,settings,snapshot:{parts,expected:snapshot},models,eventShapes,events,hub:{original,local,frames},frontmatter:frontmatter.map(input=>({input,expected:parseFrontmatter(input)})),boot:{env,expected:withoutScriptOverrides(env)}};
const output=JSON.stringify(result,null,2)+'\n';
const guide=openuiGuide();
if(process.argv.includes('--check')){
  if(fs.readFileSync(path.join(dir,'cases.json'),'utf8')!==output || fs.readFileSync(path.join(dir,'openui-guide.txt'),'utf8')!==guide)throw Error('TS oracle fixtures drifted; regenerate and review');
}else{
  fs.writeFileSync(path.join(dir,'cases.json'),output);fs.writeFileSync(path.join(dir,'openui-guide.txt'),guide);
}
console.log(`ACH-275 oracle: ${settings.length} settings cases, ${models.length} catalogs, ${eventShapes.length} event variants`);
