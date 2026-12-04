import { useEffect, useMemo, useRef, useState } from 'react';
import type { Agent } from '../../shared/types.ts';
import { api } from '../api.ts';
import { open, openToSide, setProject } from '../layout.ts';
import { attempt, useApp } from '../store.ts';
import { createVisiblePoll, pollSignature } from '../visiblePoll.ts';
import { setWorkUi } from '../work/workData.ts';

import { producedGroups, startOfDay, type OverviewTarget, type ProducedGroup, type ProducedSnapshot } from './overviewModel.ts';
/** Opens what an output row stands for: the diff, the commit in Work, the walkthrough, or the report's conversation. */
export function openOutput(target:OverviewTarget){
  if(target.kind==='diff')return void attempt(async()=>{const git=await api.gitStatus({agent:target.agentId});if(git.files[0])openToSide({kind:'diff',root:{agent:target.agentId},path:git.files[0].path});});
  if(target.kind==='commit'){if(target.projectId){setProject(target.projectId);setWorkUi(target.projectId,{tab:'graph',selected:{kind:'commit',id:target.hash}});}open({kind:'work'});}
  else if(target.kind==='walkthrough')open({kind:'walkthrough',agentId:target.agentId,id:target.id,title:target.title});
  else openToSide({kind:'comms',conversationId:target.conversationId});
}
/** Only while Overview is mounted; old/missing endpoints yield no invented output. */
export function useOverviewData(agent:Agent,team:boolean,now:number):{groups:ProducedGroup[]} {
  const agents=useApp(s=>s.snapshot?.agents);
  const list=team?(agents??[]):[agent];
  const signature=list.map(a=>`${a.id}:${a.status}:${a.turns}`).join('|');
  const [snapshots,setSnapshots]=useState<Record<string,ProducedSnapshot>>({});
  const opened=useRef({scope:'',ids:new Set<string>()});
  useEffect(()=>{
    let alive=true;
    const scope=`${team?'team':'agent'}:${agent.id}`;
    if(opened.current.scope!==scope)opened.current={scope,ids:new Set()};
    const load=async()=>{
      const next:Record<string,ProducedSnapshot>={};let cursor=0;
      const worker=async()=>{while(alive&&document.visibilityState!=='hidden'&&cursor<list.length){const a=list[cursor++];try{
        // An opening needs current disk state; turn-end/timer refreshes use the server cache.
        const fresh=!opened.current.ids.has(a.id);
        const response=await fetch(`/api/agents/${encodeURIComponent(a.id)}/produced${fresh?'?fresh=1':''}`);
        if(!response.ok)continue;
        const data=await response.json() as ProducedSnapshot;
        if(Array.isArray(data.commits)&&Array.isArray(data.walkthroughs)&&Array.isArray(data.reports)){next[a.id]=data;opened.current.ids.add(a.id);}
      }catch{/* Older backend or unavailable source: omit it. */}}};
      await Promise.all(Array.from({length:Math.min(3,list.length)},worker));
      if(!alive||document.visibilityState==='hidden'||cursor<list.length)return undefined;
      setSnapshots(next);
      return pollSignature(Object.fromEntries(Object.entries(next).map(([id,data])=>[id,pollSignature(data,['at'])])));
    };
    const poll=createVisiblePoll({read:load,interval:15_000});
    return()=>{alive=false;poll.stop();};
    // IDs/status/turns invalidate output; activity updates alone never trigger a git scan.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[agent.id,team,signature]);
  // The team's Overview counts today's work; an agent's own counts all it has to show.
  const since=team?startOfDay(now):0;
  const groups=useMemo(()=>producedGroups(list,snapshots,team,since),[snapshots,signature,team,since]);
  return {groups};
}
