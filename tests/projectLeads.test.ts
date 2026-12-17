// ACH-555: project lead permissions, feeds and batch delivery through the native core.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { BATCH_OVER_PROMPT, LEAD_CHAIN, LEAD_USER_ONLY, roleInstructions, SUPER_LEADS, SUPER_LEADS_UPDATE, agentLeadsText, superLeadsText } from '../shared/roles.ts';
import { remoteId } from '../shared/machines.ts';
import { startRust } from './contract/target.ts';
import { device,turnOn,pairingLink,STANDS_FOR } from './contract/remoteDevice.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';
await ensureRustTestBinaries();

async function team() {
 const t=await startRust({env:{PODCODE_CONTRACT_REMOTE_LOOPBACK:STANDS_FOR}});
 try {
  await t.api.settings({superQuietFrom:'00:00',superQuietTo:'00:00',superWake:false,superMorning:false});
  const web=await t.api.addProject({path:t.dir('web')}),api=await t.api.addProject({path:t.dir('api')});
  const make=(name:string,projectId=web.id,role='dev')=>t.api.createAgent({name,engine:'claude',projectId,role});
  const ada=await make('Ada'),bo=await make('Bo'),dee=await make('Dee',web.id,'custom'),lea=await make('Lea',web.id,'lead'),cy=await make('Cy',api.id),sup=await t.api.createSuper();
  const turns=new Map<string,Awaited<ReturnType<typeof t.engines.nextTurn>>>();
  const work=async(a:any,text=`Keep going, ${a.name}.`)=>{await t.api.send(a.id,text);const turn=await t.engines.nextTurn({text});turns.set(a.id,turn);return turn;};
  for(const a of [ada,bo,dee,lea,cy,sup])await work(a);
  const call=async(a:any,tool:string,args:Record<string,unknown>={})=>{
   const r=await t.api.comms(turns.get(a.id)!.token!,tool,args);if(r.status!==200)throw Object.assign(new Error(r.json?.error??r.text),{status:r.status});return r.json?.podcodeMidTurnMail?r.json.result:r.json;
  };
  const disk=async()=>{await t.idle();return JSON.parse(fs.readFileSync(path.join(t.home!,'state.json'),'utf8'));};
  const project=async(id:string)=>(await t.api.state()).projects.find((p:any)=>p.id===id);
  const agent=async(id:string)=>(await disk()).agents.find((a:any)=>a.id===id);
  const updates=async(a:any)=>(await agent(a.id)).issueUpdates??[];
  const notes=async()=>(await disk()).superPending??[];
  const feed=async()=>(await notes()).filter((n:any)=>/^(issue-feed:|batch:)/.test(n.key));
  const add=async(text:string,projectId=web.id)=>(await t.api.addIssue({text,projectId})).issues.find((i:any)=>i.text===text);
  const issue=async(id:string)=>(await t.api.superView()).issues.find((i:any)=>i.id===id);
  const lead=(id:string,leadId:string|null)=>t.api.setProjectLead(id,{leadId});
  const idle=async(a:any)=>{await turns.get(a.id)!.complete();await t.idle();};
  return {t,web,api,ada,bo,dee,lea,cy,sup,turns,work,call,disk,project,agent,updates,notes,feed,add,issue,lead,idle};
 }catch(error){await t.stop();throw error;}
}
const refused=(status:number,message?:RegExp|string)=>(e:any)=>e.status===status&&(message===undefined||typeof message==='string'?message===undefined||e.message===message:message.test(e.message));

test('the user sets and clears one lead, preserves its role and publishes and persists the pick',async()=>{
 const h=await team(),socket=await h.t.ws();try{
  assert.equal((await h.project(h.web.id)).leadId,undefined);
  const set=await h.t.http('PATCH',`/api/projects/${h.web.id}/lead`,{leadId:h.dee.id});assert.equal(set.status,200);assert.equal(set.json.leadId,h.dee.id);
  assert.equal((await h.project(h.web.id)).leadId,h.dee.id);assert.equal((await h.project(h.api.id)).leadId,undefined);
  const event=await socket.next(m=>m.type==='project'&&m.project.id===h.web.id&&m.project.leadId===h.dee.id,'the lead project event');assert.deepEqual([event.project.id,event.project.leadId],[h.web.id,h.dee.id]);
  assert.equal((await h.agent(h.dee.id)).role,'custom');assert.equal((await h.disk()).projects.find((p:any)=>p.id===h.web.id).leadId,h.dee.id);
  assert.equal((await h.t.http('PATCH',`/api/projects/${h.web.id}/lead`,{leadId:h.lea.id})).status,200);assert.equal((await h.project(h.web.id)).leadId,h.lea.id);
  const cleared=await h.t.http('PATCH',`/api/projects/${h.web.id}/lead`,{leadId:null});assert.equal(cleared.status,200);assert.equal('leadId'in cleared.json,false);assert.equal((await h.project(h.web.id)).leadId,undefined);
  assert.equal((await h.disk()).projects.find((p:any)=>p.id===h.web.id).leadId,undefined);
  await h.lead(h.web.id,h.dee.id);assert.equal((await h.t.http('PATCH',`/api/projects/${h.web.id}`,{name:'web two',leadId:h.ada.id})).status,200);
  const changed=await h.project(h.web.id);assert.deepEqual([changed.name,changed.leadId],['web two',h.dee.id]);
 }finally{await socket.close();await h.t.stop();}
});

test('only the local user picks a lead; comms tokens and paired devices cannot set or clear it',async()=>{
 const h=await team();try{
  for(const a of [h.sup,h.dee,h.lea,h.ada])await assert.rejects(h.call(a,'set_project_lead',{project:'web',agent_id:h.dee.id}),refused(403,/Only the user picks a project's lead/));
  await h.lead(h.web.id,h.dee.id);await assert.rejects(h.call(h.sup,'set_project_lead',{project:'web',agent_id:null}),refused(403));assert.equal((await h.project(h.web.id)).leadId,h.dee.id);
  await h.lead(h.web.id,null);await h.call(h.sup,'update_agent',{agent_id:h.dee.id,role:'lead',why:'Trying to make a lead.'});assert.equal((await h.project(h.web.id)).leadId,undefined);
  const route=`/api/projects/${h.web.id}/lead`;
  const unauth=async(headers:Record<string,string>={})=>fetch(h.t.base+route,{method:'PATCH',headers:{'content-type':'application/json',...headers},body:JSON.stringify({leadId:h.dee.id})});
  assert.equal((await unauth()).status,401);
  for(const a of [h.dee,h.sup]){const token=h.turns.get(a.id)!.token!;assert.equal((await unauth({authorization:`Bearer ${token}`})).status,401);assert.equal((await unauth({'x-podcode-key':token})).status,401);}
  assert.equal((await h.project(h.web.id)).leadId,undefined);assert.equal((await h.t.http('PATCH',route,{leadId:h.dee.id})).status,200);
  const port=await turnOn(h.t),link=await pairingLink(h.t);const paired=await device(port,'POST','/api/remote/pair',{body:{code:link.split('#')[1],name:'Laptop'}});assert.equal(paired.status,201);const token=paired.json.token;
  const read=await device(port,'GET','/api/state',{token});assert.equal(read.json.projects.find((p:any)=>p.id===h.web.id).leadId,h.dee.id);
  const denied=await device(port,'PATCH',route,{token,body:{leadId:null}});assert.equal(denied.status,404,'the local-only route is not registered on the paired listener');assert.equal((await h.project(h.web.id)).leadId,h.dee.id);
 }finally{await h.t.stop();}
});

test('invalid, foreign and malformed lead picks fail, while all-project and multi-project agents qualify',async()=>{
 const h=await team();try{
  await assert.rejects(h.lead(h.web.id,h.cy.id),refused(400,/Cy does not work on web/));await assert.rejects(h.lead(h.web.id,h.sup.id),refused(400,/The SuperAgent cannot be a project's lead/));
  await assert.rejects(h.lead(h.web.id,'no-such-agent'),refused(404));await assert.rejects(h.lead('no-such-project',h.dee.id),refused(404));
  for(const leadId of [42,{},[h.dee.id],undefined,true])assert.equal((await h.t.http('PATCH',`/api/projects/${h.web.id}/lead`,{leadId})).status,400);
  await assert.rejects(h.lead(h.web.id,remoteId('mach_0a1b2c3d',h.dee.id)),refused(400,/An agent on a paired machine cannot lead a project here/));assert.equal((await h.project(h.web.id)).leadId,undefined);
  const denied=await h.t.http('PATCH',`/api/projects/${h.web.id}/lead`,{leadId:h.cy.id});assert.equal(denied.status,400);assert.match(denied.json.error,/Cy does not work on web/);
  const all=await h.t.api.createAgent({name:'Zed',engine:'claude',projectIds:null});assert.equal((await h.lead(h.api.id,all.id)).leadId,all.id);
  await h.idle(h.cy);await h.t.api.updateAgent(h.cy.id,{projectIds:[h.api.id,h.web.id]});assert.equal((await h.lead(h.web.id,h.cy.id)).leadId,h.cy.id);
 }finally{await h.t.stop();}
});

test('a picked lead creates batches whatever its role, only in its led projects and with write permission',async()=>{
 const h=await team();try{
  const one=(ref:string)=>({issues:[{ref,text:`Part ${ref}`}]});
  assert.equal((await h.call(h.lea,'create_issues',one('a'))).created.length,1);
  for(const a of [h.dee,h.ada])await assert.rejects(h.call(a,'create_issues',one('x')),refused(403,'Only a lead creates issues in a batch.'));
  await h.lead(h.web.id,h.dee.id);const made=(await h.call(h.dee,'create_issues',one('b'))).created;
  assert.equal((await h.issue(made[0].id)).batch.leadId,h.dee.id);
  await assert.rejects(h.call(h.lea,'create_issues',one('c')),refused(403,"Dee leads web: only a project's lead creates a batch there."));
  await assert.rejects(h.call(h.ada,'create_issues',one('d')),refused(403));
  await assert.rejects(h.call(h.dee,'create_issues',{project:'api',...one('e')}),refused(403,/only in a project you work on/));
  await assert.rejects(h.call(h.cy,'create_issues',one('f')),refused(403));
  await h.idle(h.dee);await h.t.api.updateAgent(h.dee.id,{projectIds:[h.web.id,h.api.id]});await h.work(h.dee);
  await assert.rejects(h.call(h.dee,'create_issues',{project:'api',...one('g')}),refused(403,'Only a lead creates issues in a batch.'));
  await h.t.api.updateAgent(h.dee.id,{autonomy:'readonly'});await assert.rejects(h.call(h.dee,'create_issues',one('h')),refused(403,/Plan-only/));
  await h.lead(h.web.id,null);assert.equal((await h.call(h.lea,'create_issues',one('i'))).created.length,1);
 }finally{await h.t.stop();}
});

test('batch dependencies never write into a different led project without its lead',async()=>{
 const h=await team();try{
  await h.idle(h.lea);await h.t.api.updateAgent(h.lea.id,{projectIds:[h.web.id,h.api.id]});await h.work(h.lea);
  const theirs=await h.add('Rate limit the API',h.api.id);
  const first=(await h.call(h.lea,'create_issues',{project:'web',issues:[{ref:'a',text:'Show the limit',needs:[theirs.key]}]})).created;
  assert.ok((await h.issue(theirs.id)).relations.some((r:any)=>r.type==='blocks'&&r.issueId===first[0].id));
  await h.lead(h.api.id,h.cy.id);
  const counts=async()=>{const i=await h.issue(theirs.id);return{issues:(await h.t.api.superView()).issues.length,relations:i.relations.length,activity:i.activity.length};};
  const before=await counts();
  await assert.rejects(h.call(h.lea,'create_issues',{project:'web',issues:[{ref:'b',text:'Show the quota',needs:[theirs.key]}]}),refused(403,`Cy leads api: only a project's lead adds a dependency to its issues, so the batch cannot need ${theirs.key}.`));
  assert.deepEqual(await counts(),before);
  const local=await h.add('Port the parser');const ok=(await h.call(h.lea,'create_issues',{project:'web',issues:[{ref:'c',text:'Part c',needs:[local.key]},{ref:'d',text:'Part d',needs:['c']}]})).created;assert.equal(ok.length,2);
  const mine=(await h.call(h.cy,'create_issues',{issues:[{ref:'e',text:'Document the limit',needs:[theirs.key]}]})).created;
  assert.ok((await h.issue(theirs.id)).relations.some((r:any)=>r.type==='blocks'&&r.issueId===mine[0].id));
 }finally{await h.t.stop();}
});

test('the live prompt names the picked lead and its workers, and shared role text preserves the reporting chain',async()=>{
 const h=await team();try{
  for(const a of [h.dee,h.ada,h.cy,h.sup])assert.ok(!h.turns.get(a.id)!.prompt.includes('Project leads, picked by the user'));
  await h.lead(h.web.id,h.dee.id);
  const next=async(a:any)=>{await h.idle(a);return(await h.work(a,`Next ${a.name}.`)).prompt;};
  const lead=await next(h.dee);assert.ok(lead.includes(agentLeadsText(['web'],[])));
  assert.match(lead,/The user picked you as the lead of web \(ALL-D18\)\. Split the work there into claimable issues with create_issues[\s\S]*come to you as issue updates at your next turn\. Send the SuperAgent a rollup with send_message when a batch is over or work is blocked\. You do not merge: the SuperAgent merges after a reviewer's pass\./);
  const worker=await next(h.ada);assert.ok(worker.includes(agentLeadsText([],[{project:'web',lead:'Dee'}])));assert.match(worker,/Dee leads web \(the user's pick, ALL-D18\): it hears your claims, progress and results there\. Bring blockers on that work to Dee with send_message; choices beyond your task still go to the SuperAgent\./);
  const other=await next(h.cy);assert.ok(!other.includes(agentLeadsText([],[{project:'web',lead:'Dee'}])));
  const superText=await next(h.sup);assert.ok(superText.includes(superLeadsText([{project:'web',lead:'Dee',stopped:false}])));
  assert.match(superText,/Project leads, picked by the user \(ALL-D18\); you never pick or change one:\n- web: Dee\nA lead splits its project's work into issues and hears its workers' claims, progress, results and batch_finished; it sends you a rollup\. You stand in as lead for every other project and for issues in no project: their updates come to you\./);
  await h.t.api.stop(h.dee.id);assert.match(await next(h.sup),/\n- web: Dee \(stopped: you stand in until the user restarts it\)\n/);
  await h.lead(h.web.id,null);assert.match(await next(h.ada),/No project you work on has a lead now: the SuperAgent stands in as lead \(ALL-D18\)\./);
  assert.match(agentLeadsText(['web','api'],[]),/the lead of web and api \(ALL-D18\)/);
  assert.equal(agentLeadsText([],[{project:'web',lead:'Dee'},{project:'api',lead:'Cy'}]).split('\n').length,2);assert.equal(superLeadsText([]),'');
  assert.ok(roleInstructions('lead').includes(LEAD_CHAIN));assert.match(LEAD_CHAIN,/Workers report to their project's lead, and a lead reports to the SuperAgent, which merges after a reviewer's pass\./);
  assert.ok(roleInstructions('super').includes(SUPER_LEADS));assert.equal(SUPER_LEADS,"A project's lead, which only the user picks, splits that project's work and sends you a rollup; with no lead, and for issues in no project, you stand in as lead.");
  for(const text of [SUPER_LEADS,LEAD_CHAIN])assert.doesNotMatch(text,/\b[A-Z]{2,5}-[DN]\d+/);
  assert.match(SUPER_LEADS_UPDATE,/A project's lead follows its own project and sends you a rollup; you stand in as lead where a project has none and for issues in no project, so those updates come to you\. Only the user picks a lead\./);
  for(const role of ['dev','reviewer','tester','planner','scout','custom'] as const)assert.ok(!roleInstructions(role).includes(LEAD_CHAIN));
 }finally{await h.t.stop();}
});

test('a finished batch wakes its project lead once for a rollup, while unled and legacy batches keep their recipients',async()=>{
 const h=await team();try{
  const wakes=(a:any)=>h.t.engines.turns.filter(turn=>turn.token===h.turns.get(a.id)!.token&&turn.prompt.endsWith(BATCH_OVER_PROMPT));
  const waitWake=async(a:any)=>{const turn=await h.t.engines.nextTurn({token:h.turns.get(a.id)!.token!,text:BATCH_OVER_PROMPT});h.turns.set(a.id,turn);return turn;};
  await h.lead(h.web.id,h.dee.id);
  const [a,b]=(await h.call(h.dee,'create_issues',{issues:[{ref:'a',text:'First part'},{ref:'b',text:'Second part',needs:['a']}]})).created;
  await h.idle(h.dee);await h.t.api.updateIssue(a.id,{status:'done'});await h.t.idle();
  assert.equal(wakes(h.dee).length,0);assert.equal((await h.updates(h.dee)).filter((l:string)=>l.includes(`${a.key} "First part" is done`)).length,1);
  await h.t.api.updateIssue(b.id,{status:'canceled'});const finished=await waitWake(h.dee);
  const line=`batch_finished: your batch of 2 (${a.key}, ${b.key}) is over: 1 done, 0 failed, 1 canceled`;
  assert.equal(finished.prompt.split(line).length-1,1);assert.equal(wakes(h.dee).length,1);assert.ok(finished.prompt.endsWith(BATCH_OVER_PROMPT));
  assert.match(BATCH_OVER_PROMPT,/send the SuperAgent a short rollup with send_message: what is done, what failed or was canceled, and what is left/);
  assert.deepEqual(await h.feed(),[]);
  await h.call(h.dee,'send_message',{to_agent_id:h.sup.id,text:'Rollup: first part done, second canceled.'});
  assert.ok((await h.disk()).messages.some((m:any)=>m.fromAgentId===h.dee.id&&m.toAgentId===h.sup.id&&/Rollup/.test(m.text)));
  await h.t.api.updateIssue(b.id,{status:'todo'});await h.t.api.updateIssue(b.id,{status:'done'});await h.t.idle();assert.equal(wakes(h.dee).length,1);
  await h.lead(h.web.id,null);const [c]=(await h.call(h.lea,'create_issues',{issues:[{ref:'c',text:'Third part'}]})).created;
  await h.idle(h.lea);await h.t.api.updateIssue(c.id,{status:'done'});await waitWake(h.lea);
  assert.ok((await h.feed()).some((n:any)=>n.key.startsWith('batch:')&&/Lea's batch of 1/.test(n.text)));assert.equal(wakes(h.lea).length,1);
  const [d]=(await h.call(h.lea,'create_issues',{issues:[{ref:'d',text:'Fourth part'}]})).created;
  await h.lead(h.web.id,h.dee.id);await h.idle(h.dee);await h.idle(h.lea);const before=await h.feed();
  await h.call(h.ada,'claim_issue',{issue_id:d.key});
  for(const who of [h.dee,h.lea])assert.equal((await h.updates(who)).filter((l:string)=>l.startsWith(`Ada claimed ${d.key}`)).length,1);
  assert.deepEqual(await h.feed(),before);
  await h.t.api.updateIssue(d.id,{status:'done'});const legacy=await waitWake(h.dee);
  assert.ok(legacy.prompt.includes(`batch_finished: Lea's batch of 1 (${d.key})`));
  assert.ok((await h.updates(h.lea)).some((l:string)=>l.startsWith(`batch_finished: your batch of 1 (${d.key})`)));
  assert.deepEqual(await h.feed(),before);assert.equal(wakes(h.dee).length,2);assert.equal(wakes(h.lea).length,1);assert.notEqual((await h.agent(h.lea.id)).status,'working');
 }finally{await h.t.stop();}
});

test('issue reports reach a picked lead once, stay as mail when addressed to it, and make no unled feed',async()=>{
 const h=await team();try{
  await h.lead(h.web.id,h.dee.id);const x=await h.add('Ship dark mode');
  const receipt=await h.call(h.sup,'delegate_task',{to_agent_id:h.ada.id,kind:'implementation',task:'Build it',acceptance_criteria:'Tests pass',issue:x.key});
  await h.call(h.ada,'report_result',{message_id:receipt.id,outcome:'done',summary:'Built on feat/dark-mode.',evidence:'npm test'});
  assert.ok((await h.updates(h.dee)).some((u:string)=>u.includes(`Ada on ${x.key} "Ship dark mode": Reported done: Built on feat/dark-mode.`)), JSON.stringify({updates:await h.updates(h.dee),issue:await h.issue(x.id),receipt}));
  assert.deepEqual(await h.feed(),[]);
  const y=await h.add('Ship the toggle');
  await assert.rejects(h.call(h.dee,'delegate_task',{to_agent_id:h.bo.id,kind:'implementation',task:'Build the toggle',acceptance_criteria:'Tests pass',issue:y.key}),refused(403));
  await h.lead(h.web.id,h.lea.id);const own=await h.call(h.lea,'delegate_task',{to_agent_id:h.bo.id,kind:'implementation',task:'Build the toggle',acceptance_criteria:'Tests pass',issue:y.key});
  const before=(await h.updates(h.lea)).filter((u:string)=>u.includes('Reported')).length;
  await h.call(h.bo,'report_result',{message_id:own.id,outcome:'done',summary:'Toggle built.',evidence:'npm test'});
  assert.equal((await h.updates(h.lea)).filter((u:string)=>u.includes('Reported')).length,before);
  assert.ok((await h.disk()).messages.some((m:any)=>m.fromAgentId===h.bo.id&&m.toAgentId===h.lea.id));
  await h.lead(h.web.id,null);const z=await h.add('Ship the picker');const third=await h.call(h.sup,'delegate_task',{to_agent_id:h.ada.id,kind:'implementation',task:'Build the picker',acceptance_criteria:'Tests pass',issue:z.key});
  await h.call(h.ada,'report_result',{message_id:third.id,outcome:'done',summary:'Picker built.',evidence:'npm test'});
  assert.ok(!(await h.feed()).some((n:any)=>n.key.endsWith(':report')));
 }finally{await h.t.stop();}
});

test('a stopped lead hands unread lines over once, keeps the pick, and resumes routing on a new user turn',async()=>{
 const h=await team();try{
  await h.lead(h.web.id,h.dee.id);const x=await h.add('Port the parser');await h.idle(h.dee);
  await h.call(h.ada,'claim_issue',{issue_id:x.key});await h.call(h.ada,'post_progress',{issue_id:x.key,note:'Halfway.'});
  const unread=await h.updates(h.dee);assert.deepEqual(unread.map((u:string)=>u.replace(/ ".*/,'')),[`Ada claimed ${x.key}`,`Ada on ${x.key}`]);assert.deepEqual(await h.feed(),[]);
  const before=await h.t.advanceClock(0);await h.t.api.stop(h.dee.id);const after=await h.t.advanceClock(0);
  assert.equal((await h.project(h.web.id)).leadId,h.dee.id);
  const notes=await h.notes(),told=notes.filter((n:any)=>n.key.startsWith(`lead-stopped:${h.dee.id}:`)),handed=notes.filter((n:any)=>n.key.startsWith(`lead-update:${h.dee.id}:`));
  assert.equal(told.length,1);assert.match(told[0].text,/^Dee, lead of web, was stopped\. You stand in as its lead until the user restarts Dee/);
  assert.deepEqual(handed.map((n:any)=>n.text),unread);
  const at=Number(handed[0].key.split(':')[2]);assert.ok(at>=before&&at<=after);assert.deepEqual(handed.map((n:any)=>n.key),[`lead-update:${h.dee.id}:${at}:0`,`lead-update:${h.dee.id}:${at}:1`]);
  assert.ok(notes.indexOf(told[0])<notes.indexOf(handed[0]));assert.deepEqual(await h.updates(h.dee),[]);assert.equal((await h.agent(h.dee.id)).ledUpdates,undefined);
  await h.t.api.stop(h.dee.id);assert.deepEqual(await h.notes(),notes);
  await h.call(h.ada,'post_progress',{issue_id:x.key,note:'Three quarters.'});assert.deepEqual((await h.feed()).map((n:any)=>n.key),[`issue-feed:${x.id}:progress`]);assert.deepEqual(await h.updates(h.dee),[]);
  await h.t.api.stop(h.bo.id);assert.deepEqual((await h.notes()).filter((n:any)=>/^lead-(stopped|update):/.test(n.key)),[...told,...handed]);
  const baseline=await h.feed();await h.work(h.dee);assert.deepEqual(await h.updates(h.dee),[]);
  await h.call(h.ada,'post_progress',{issue_id:x.key,note:'Nearly there.'});assert.deepEqual(await h.feed(),baseline);assert.equal((await h.updates(h.dee)).length,1);assert.match((await h.updates(h.dee))[0],/Nearly there\./);
  await h.t.advanceClock(60_000);await h.t.api.stop(h.dee.id);
  const newNotes=(await h.notes()).filter((n:any)=>!notes.some((old:any)=>old.key===n.key));const again=newNotes.filter((n:any)=>n.key.startsWith(`lead-stopped:${h.dee.id}:`));assert.equal(again.length,1);assert.notEqual(again[0].key,told[0].key);
  assert.deepEqual(newNotes.filter((n:any)=>n.key.startsWith('lead-update:')).map((n:any)=>n.text.replace(/.*: /,'')),['Nearly there.']);
 }finally{await h.t.stop();}
});

test('a picked lead is excluded from automatic claims in its project, but can claim manually and returns to ordinary work when cleared',async()=>{
 const t=await startRust();try{
  await t.api.settings({superQuietFrom:'00:00',superQuietTo:'00:00',superWake:false,superMorning:false});
  const web=await t.api.addProject({path:t.dir('web')}),api=await t.api.addProject({path:t.dir('api')});
  const eve=await t.api.createAgent({name:'Eve',engine:'claude',projectIds:[web.id,api.id]});await t.api.createSuper();await t.api.setProjectLead(web.id,{leadId:eve.id});
  await t.api.send(eve.id,'Work first.');let turn=await t.engines.nextTurn({text:'Work first.'});await turn.complete();await t.idle();
  const initial=t.engines.turns.length;const own=(await t.api.addIssue({text:'Split me among the workers',projectId:web.id})).issues.find((i:any)=>i.text==='Split me among the workers');await t.idle();await t.advanceClock(60_000);await t.idle();
  assert.equal(t.engines.turns.length,initial,'no automatic claim for its led project');
  await t.api.addIssue({text:'Rate limit the API',projectId:api.id});turn=await t.engines.nextTurn({text:'API-1 "Rate limit the API" is ready for you'});assert.equal(t.engines.turns.length,initial+1);assert.match(turn.prompt,/API-1 "Rate limit the API" is ready for you/);
  const call=async(tool:string,args:Record<string,unknown>)=>{const r=await t.api.comms(turn.token!,tool,args);assert.equal(r.status,200,r.text);return r.json?.podcodeMidTurnMail?r.json.result:r.json;};
  assert.equal((await call('claim_issue',{issue_id:own.key})).claimed.claim.agentId,eve.id);assert.ok((await call('list_ready_issues',{})).issues.every((i:any)=>i.id!==own.id));
  await t.api.setProjectLead(web.id,{leadId:null});await call('release_issue',{issue_id:own.key});await turn.complete();await t.idle();
  const returned=await t.engines.nextTurn({text:`${own.key} "Split me among the workers" is ready for you`});assert.ok(returned.prompt.includes(`${own.key} "Split me among the workers" is ready for you`));
 }finally{await t.stop();}
});

test('removing a lead broadcasts and persists the cleared pick, and routes the next progress to the SuperAgent',async()=>{
 const h=await team(),socket=await h.t.ws();try{
  await h.lead(h.web.id,h.dee.id);await h.lead(h.api.id,h.cy.id);const x=await h.add('Port the parser');await h.call(h.ada,'claim_issue',{issue_id:x.key});assert.deepEqual(await h.feed(),[]);
  await h.t.api.removeAgent(h.dee.id);assert.equal((await h.project(h.web.id)).leadId,undefined);assert.equal((await h.project(h.api.id)).leadId,h.cy.id);
  const told=(await h.notes()).filter((n:any)=>n.key===`lead-cleared:${h.web.id}`);assert.equal(told.length,1);assert.equal(told[0].text,'Dee led web and was removed. web has no lead now, so you stand in: its issue updates come to you. Only the user picks a lead.');
  const event=await socket.next(m=>m.type==='project'&&m.project.id===h.web.id&&!('leadId'in m.project),'removed lead project event');assert.deepEqual([event.project.id,'leadId'in event.project],[h.web.id,false]);
  assert.equal((await h.disk()).projects.find((p:any)=>p.id===h.web.id).leadId,undefined);
  await h.call(h.ada,'post_progress',{issue_id:x.key,note:'Halfway.'});assert.deepEqual((await h.feed()).map((n:any)=>n.key),[`issue-feed:${x.id}:progress`]);
  const before=(await h.notes()).filter((n:any)=>n.key.startsWith('lead-cleared:'));await h.t.api.removeAgent(h.bo.id);assert.deepEqual((await h.notes()).filter((n:any)=>n.key.startsWith('lead-cleared:')),before);
 }finally{await socket.close();await h.t.stop();}
});
