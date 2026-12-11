// ACH-456: record the real TS manager's journal follower and update row; no worker or app starts.
import fs from 'node:fs';
import path from 'node:path';
import { harness } from '../../helpers.ts';
import type { SuperStore } from '../../../server/superAgent.ts';
import type { RestartState } from '../../../server/restartSlot.ts';
import { localUpdateFromSlot } from '../../../shared/updates.ts';
const h = harness();
const names = ['target','build','bundle','idle','window_before','unlocked','backup','mail_before','restart','mail_after','served_commit','window_after','signature','render','grants'];
const rows = [];
const slots = [];
try {
  const store = (h.manager as unknown as {superStore: SuperStore}).superStore;
  h.manager.restartSlotPaths = () => ({ appPath: '/fixture/PodCode.app', runtime: '/fixture/node' });
  for (const phase of ['queued','building','waiting','restarting','verifying','complete','needs_attention'] as const) {
    const state: RestartState = {version:1,id:'11111111-2222-3333-4444-555555555555',requestedAt:1,updatedAt:2,phase,built:{},history:[],target:'a'.repeat(40),checks:Object.fromEntries(names.map(n=>[n,{status:phase === 'complete' ? 'passed' : n==='idle' ? 'waiting' : 'pending',detail:n==='idle'?'  Busy\n now.  ':'Not checked yet.',at:1}]))};
    if (phase==='needs_attention') { state.checks.build = {status:'failed',detail:' build failed\nplease retry ',at:2}; }
    h.manager.restartSlotRead = () => state;
    const entry = store.record({tool:'update',summary:'before',why:'fixture',restartSlot:{id:state.id,repo:'/fixture/repo',phase:'queued',checks:[],done:false}});
    h.manager.syncRestart();
    const updated = store.view(null).log.find(e=>e.id===entry.id)!;
    slots.push({state,summary:updated.summary,link:updated.restartSlot});
    for (const busy of [[],['Ada'],['Ada','Bo'],['Ada','Bo','Cy','Dee','Eli']]) {
      for (const queued of [0,1,3]) rows.push({slotIndex:slots.length-1,busy,queued,answer:localUpdateFromSlot({...updated.restartSlot!,summary:updated.summary},'0.4.3',busy,queued)});
    }
    store.updateAction(entry.id,{summary:updated.summary,restartSlot:{...updated.restartSlot!,done:true}});
  }
  fs.writeFileSync(path.join(import.meta.dirname,'golden.json'),JSON.stringify({slots,rows},null,2)+'\n');
} finally { await h.manager.shutdown(); fs.rmSync(h.dir,{recursive:true,force:true}); }
