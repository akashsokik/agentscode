// Controllers from app.ts are evaluated with recording hosts, never a live HTTP listener.
import vm from 'node:vm';
import fs from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import {sendId} from '../../../../shared/sendId.ts';
import {remoteBrowserTabs} from '../../../../shared/remoteBrowser.ts';
const source=stripTypeScriptTypes(fs.readFileSync(new URL('../../../../server/app.ts',import.meta.url),'utf8'));
const start=source.indexOf('export function apiRoutes(');
const end=source.indexOf('\n  return routes;\n}',start)+'\n  return routes;\n}'.length;
class HttpError extends Error {constructor(status,message){super(message);this.status=status;}}
const apiRoutes=vm.runInNewContext(`(${source.slice(start,end).replace('export ','')})`,{HttpError,sendId,remoteBrowserTabs,express:{raw:()=>()=>{}},sendStoredImage:(res,result)=>{res.kind='storedImage';res.body=result;},console});
export async function routeCases(){
  let calls=[];
  const results={
    'manager.snapshot':{agents:[{id:'public',role:'dev'},{id:'super',role:'super'}]},
    'manager.browser.tabList':[{id:'one',agentId:'public',takenBy:'private-machine',future:true},{id:'two',agentId:'super'},{id:'three'},{id:'four',agentId:'removed'}],
    'manager.project':{id:'p',name:'Project',path:'/fixture/project',future:true},
  };
  const argument=v=>v===undefined?{kind:'missing'}:Buffer.isBuffer(v)?{kind:'bytes',value:[...v]}:{kind:'value',value:v};
  const host=(service)=>new Proxy({}, {get(_,operation){if(['issueLinks','browser'].includes(operation))return host(`${service}.${operation}`);return(...args)=>{calls.push({service,operation,args:args.map(argument),background:operation==='dreamNow'});const result=results[`${service}.${operation}`]??{result:`${service}.${operation}`};return operation==='dreamNow'?Promise.resolve(result):result;};}});
  const routes=apiRoutes(host('manager'),host('terminals'),host('usage'),host('view'));
  const delegated=/^\/api\/(?:push-guard(?:\/|$)|update\/local$|work(?:\/|$)|github(?:\/|$)|usage(?:\/|$)|terminals(?:\/|$)|files(?:\/|$)|git(?:\/|$)|fs(?:\/|$))/;
  const selected=routes.filter(r=>!delegated.test(r.path)&&!['/api/refs','/api/refs/search','/api/refs/:id'].includes(r.path));
  const cases=[];
  async function run(route,request){
    calls=[];const params={};route.path.split('/').forEach((part,i)=>{if(part.startsWith(':'))params[part.slice(1)]=decodeURIComponent(request.path.replace(/\/$/,'').split('/')[i]);});
    const req={...request,params,query:request.query??{},headers:request.headers??{},body:request.rawBody?Buffer.from(request.rawBody):request.body};
    const res={statusCode:200,kind:'json',body:null,status(n){this.statusCode=n;return this;},json(v){this.body=v;return this;},type(){this.kind='markdown';return this;},send(v){this.body=v;return this;},end(){this.kind='empty';return this;}};
    let expected;try{await route.handlers.at(-1)(req,res);expected={calls:structuredClone(calls),response:{status:res.statusCode,kind:res.kind,body:res.body}};}catch(e){expected={status:e.status??500,error:e.message};}
    cases.push({request,expected});
  }
  for(const route of selected){
    const request={method:route.method.toUpperCase(),path:route.path.replace(/:([a-zA-Z]+)/g,'$1-fixture'),query:{},headers:{}};
    for(const body of [undefined,null,{}, {text:'hello',images:[],mentionHints:{future:true},mentions:['a'],threadId:null,sendId:'ABCDEF12-1234-5678-9012-123456789abc',leadId:null,to:'done',action:'accept',tool:'ref_get',args:{id:'ACH-D205'}}])await run(route,{...request,...(body===undefined?{}:{body})});
    if(route.path.endsWith('/attachments'))await run(route,{...request,headers:{'x-file-name':'image.png'},rawBody:[0,255,4]});
  }
  for(const [method,path,extra] of [
    ['DELETE','/api/agents/:id',{query:{worktree:'discard'}}],['DELETE','/api/agents/:id',{query:{worktree:'bad'}}],['DELETE','/api/agents/:id',{query:{worktree:['remove']}}],
    ['GET','/api/agents/:id/entries',{query:{from:'entry'}}],['GET','/api/agents/:id/entries',{query:{from:['entry']}}],
    ['GET','/api/agents/:id/produced',{query:{fresh:'1'}}],['GET','/api/agents/:id/produced',{query:{fresh:1}}],
    ['POST','/api/agents/:id/messages',{body:{sendId:'bad'}}],['POST','/api/comms',{headers:{authorization:'Bearer agent-token'}}],['POST','/api/comms',{headers:{authorization:'bearer wrong-case'}}],
    ['POST','/api/front/check',{body:{projectId:5}}],['POST','/api/front/check',{body:{projectId:null}}],
  ]){const route=routes.find(r=>r.method===method.toLowerCase()&&r.path===path);await run(route,{method,path:path.replace(':id','id-fixture'),...extra});}
  return {cases,results,inventory:selected.map(({method,path})=>({method:method.toUpperCase(),path}))};
}
