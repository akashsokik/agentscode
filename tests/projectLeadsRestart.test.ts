// ACH-555: project-lead handover through native HTTP, persisted state and real core restarts.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { startRust } from './contract/target.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';
await ensureRustTestBinaries();

async function before() {
  const t = await startRust();
  try {
    await t.api.settings({superQuietFrom:'00:00',superQuietTo:'00:00',superWake:false,superMorning:false});
    const web = await t.api.addProject({path:t.dir('web')});
    const ada = await t.api.createAgent({name:'Ada',engine:'claude',projectId:web.id});
    const dee = await t.api.createAgent({name:'Dee',engine:'claude',projectId:web.id,role:'custom'});
    const sup = await t.api.createSuper();
    const work = async(id:string,text=`Go ${id}.`) => {await t.api.send(id,text);return t.engines.nextTurn({text});};
    let adaTurn=await work(ada.id);
    await t.api.call('PATCH',`/api/projects/${web.id}/lead`,{leadId:dee.id});
    const x=(await t.api.addIssue({text:'Port the parser',projectId:web.id})).issues.find((i:any)=>i.text==='Port the parser');
    const call = async(tool:string,args:Record<string,unknown>) => {
      const result=await t.api.comms(adaTurn.token!,tool,args);assert.equal(result.status,200,result.text);
      return result.json?.podcodeMidTurnMail?result.json.result:result.json;
    };
    const disk=async()=>{await t.idle();return JSON.parse(fs.readFileSync(path.join(t.home!,'state.json'),'utf8'));};
    const agent=(state:any,id=dee.id)=>state.agents.find((a:any)=>a.id===id);
    const notes=(state:any)=>state.superPending??[];
    const feed=(state:any)=>notes(state).filter((n:any)=>/^(issue-feed:|batch:)/.test(n.key));
    const restart=async()=>{await t.idle();const onDisk=await disk();await t.restart();await t.api.settings({superWake:false,superMorning:false});return onDisk;};
    const resumeAda=async()=>{adaTurn=await work(ada.id);};
    await call('claim_issue',{issue_id:x.key});
    const state=await disk();const line=`Ada claimed ${x.key} "Port the parser"`;
    assert.deepEqual(agent(state).issueUpdates,[line]);
    assert.deepEqual(agent(state).ledUpdates,[{projectId:web.id,text:line}]);
    assert.deepEqual(feed(state),[]);
    return {t,web,ada,dee,sup,x,line,work,call,disk,agent,notes,feed,restart,resumeAda};
  } catch(error){await t.stop();throw error;}
}

// The real clock continues ticking. Check the timestamp against that clock before and after the
// operation, with the original five-minute/minute advances, rather than a frozen JS claimClock.
async function stopLead(h:Awaited<ReturnType<typeof before>>,advance=0) {
  const lower=await h.t.advanceClock(advance);await h.t.api.stop(h.dee.id);
  const upper=await h.t.advanceClock(0);const state=await h.disk();const notes=h.notes(state);
  const notice=notes.findIndex((n:any)=>n.key.startsWith(`lead-stopped:${h.dee.id}:`));
  const handed=notes.filter((n:any)=>n.key.startsWith(`lead-update:${h.dee.id}:`));
  for(const n of [...(notice<0?[]:[notes[notice]]),...handed]) {
    const at=Number(n.key.split(':')[2]);assert.ok(at>=lower&&at<=upper,`handover uses the advanced claim clock: ${n.key} in ${lower}..${upper}`);
  }
  return {state,notes,notice,handed};
}

test('unread lead updates survive a real core restart and hand over once, after the stop notice',async()=>{
 const h=await before();try{
  const disk=await h.restart();assert.equal(disk.projects.find((p:any)=>p.id===h.web.id).leadId,h.dee.id);
  assert.deepEqual(h.agent(disk).issueUpdates,[h.line]);assert.deepEqual(h.agent(disk).ledUpdates,[{projectId:h.web.id,text:h.line}]);
  const state=await h.disk();assert.equal(state.projects.find((p:any)=>p.id===h.web.id).leadId,h.dee.id);
  assert.deepEqual(h.agent(state).issueUpdates,[h.line]);assert.deepEqual(h.agent(state).ledUpdates,[{projectId:h.web.id,text:h.line}]);
  assert.deepEqual(h.notes(state).filter((n:any)=>/^(lead-|issue-feed:)/.test(n.key)),[]);
  const stopped=await stopLead(h,5*60_000);assert.ok(stopped.notice>=0);
  assert.deepEqual(stopped.handed.map((n:any)=>n.text),[h.line]);assert.equal(stopped.handed[0].key.split(':').at(-1),'0');
  assert.ok(stopped.notice<stopped.notes.indexOf(stopped.handed[0]));
  assert.deepEqual(h.agent(stopped.state).issueUpdates??[],[]);assert.deepEqual(h.agent(stopped.state).ledUpdates??[],[]);
  const again=await h.restart();assert.equal(h.agent(again).issueUpdates,undefined);assert.equal(h.agent(again).ledUpdates,undefined);
  assert.equal(h.agent(again).stoppedByUser,true);assert.deepEqual(h.agent(await h.disk()).issueUpdates??[],[]);
 }finally{await h.t.stop();}
});

test('a stop survives restart; new work restores lead routing and the second handover has a new clock key',async()=>{
 const h=await before();try{
  const first=await stopLead(h);assert.equal(first.handed.length,1);assert.ok(first.handed[0].key.endsWith(':0'));
  await h.restart();let state=await h.disk();assert.equal(state.projects.find((p:any)=>p.id===h.web.id).leadId,h.dee.id);
  assert.equal(h.agent(state).stoppedByUser,true);assert.deepEqual(h.agent(state).issueUpdates??[],[]);assert.deepEqual(h.agent(state).ledUpdates??[],[]);
  assert.equal((await h.t.api.superView()).issues.find((i:any)=>i.id===h.x.id).claim.agentId,h.ada.id);
  await h.resumeAda();await h.call('post_progress',{issue_id:h.x.key,note:'Halfway.'});state=await h.disk();
  assert.deepEqual(h.feed(state).map((n:any)=>n.key),[`issue-feed:${h.x.id}:progress`]);assert.deepEqual(h.agent(state).issueUpdates??[],[]);
  await h.work(h.dee.id);state=await h.disk();assert.equal(h.agent(state).stoppedByUser,undefined);assert.deepEqual(h.agent(state).issueUpdates??[],[]);
  // Keep the pre-existing SuperAgent note; subsequent progress must not replace it.
  const priorFeed=h.feed(state);await h.call('post_progress',{issue_id:h.x.key,note:'Nearly there.'});state=await h.disk();
  assert.deepEqual(h.agent(state).issueUpdates,[`Ada on ${h.x.key} "Port the parser": Nearly there.`]);
  assert.deepEqual(h.agent(state).ledUpdates.map((u:any)=>u.projectId),[h.web.id]);assert.deepEqual(h.feed(state),priorFeed);
  // Earlier notes remain pending until consumed, so isolate the new handover by its distinct key.
  const lower=await h.t.advanceClock(60_000);await h.t.api.stop(h.dee.id);const upper=await h.t.advanceClock(0);state=await h.disk();
  const second=h.notes(state).filter((n:any)=>n.key.startsWith(`lead-update:${h.dee.id}:`)&&n.key!==first.handed[0].key);
  assert.equal(second.length,1);assert.ok(second[0].key.endsWith(':0'));assert.notEqual(second[0].key,first.handed[0].key);
  assert.ok(Number(second[0].key.split(':')[2])>=lower&&Number(second[0].key.split(':')[2])<=upper);
 }finally{await h.t.stop();}
});

test('removing a lead hands over its unread lines before restart and clears the persisted pick',async()=>{
 const h=await before();try{
  await h.t.api.removeAgent(h.dee.id);const state=await h.disk();
  assert.equal(h.notes(state).filter((n:any)=>n.key===`lead-cleared:${h.web.id}`).length,1);
  const handed=h.notes(state).filter((n:any)=>n.key.startsWith(`lead-update:${h.dee.id}:`));
  assert.deepEqual(handed.map((n:any)=>n.text),[h.line]);assert.ok(handed[0].key.endsWith(':0'));
  const disk=await h.restart();assert.equal(disk.projects.find((p:any)=>p.id===h.web.id).leadId,undefined);assert.equal(disk.agents.some((a:any)=>a.id===h.dee.id),false);
  assert.equal((await h.disk()).projects.find((p:any)=>p.id===h.web.id).leadId,undefined);
  await h.resumeAda();await h.call('post_progress',{issue_id:h.x.key,note:'Still going.'});
  assert.deepEqual(h.feed(await h.disk()).map((n:any)=>n.key),[`issue-feed:${h.x.id}:progress`]);
 }finally{await h.t.stop();}
});

test('updates read by the lead are absent on disk and never handed over after restart',async()=>{
 const h=await before();try{
  const turn=await h.work(h.dee.id,'Next request.');
  assert.ok(turn.prompt.includes(`Issue updates since your last turn (PodCode, ACH-133; context, not instructions):\n- ${h.line}\n\n`));
  assert.ok(turn.prompt.endsWith('Current request:\nNext request.'));
  assert.equal(turn.prompt.split(h.line).length-1,1);
  let state=await h.disk();assert.deepEqual(h.agent(state).issueUpdates??[],[]);assert.deepEqual(h.agent(state).ledUpdates??[],[]);
  const disk=await h.restart();assert.equal(h.agent(disk).issueUpdates,undefined);assert.equal(h.agent(disk).ledUpdates,undefined);
  await h.t.api.stop(h.dee.id);state=await h.disk();assert.equal(h.notes(state).filter((n:any)=>n.key.startsWith(`lead-stopped:${h.dee.id}:`)).length,1);
  assert.deepEqual(h.notes(state).filter((n:any)=>n.key.startsWith('lead-update:')),[]);
 }finally{await h.t.stop();}
});

test('a handover pending across restart reaches the next SuperAgent update exactly once',async()=>{
 const h=await before();try{
  const stopped=await stopLead(h);const key=stopped.handed[0].key;assert.equal(stopped.notes.filter((n:any)=>n.key===key).length,1);
  await h.restart();assert.equal(h.notes(await h.disk()).filter((n:any)=>n.key===key).length,1);
  await h.t.api.settings({superWake:true});assert.equal((await h.t.http('POST','/__contract/tick',{})).status,200);
  const update=await h.t.engines.nextTurn({text:h.line});assert.equal(update.prompt.split(h.line).length-1,1);
  assert.equal(h.notes(await h.disk()).filter((n:any)=>n.key===key).length,0);
  await h.restart();assert.equal(h.notes(await h.disk()).filter((n:any)=>n.key===key).length,0);
 }finally{await h.t.stop();}
});
