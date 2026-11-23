import type { Agent, AgentProduced } from '../../shared/types.ts';
export type OverviewTarget = {kind:'diff';agentId:string}|{kind:'commit';projectId:string|undefined;hash:string}|{kind:'walkthrough';agentId:string;id:string;title:string}|{kind:'report';conversationId:string};
export type ProducedSnapshot = AgentProduced;
export interface OverviewOutputRecord {id:string;kind:'diff'|'commit'|'walkthrough'|'report';title:string;detail:string;at:number;outcome?:string;
  /** Uncommitted work only: how many files, and the lines added and removed. */
  files?:number;added?:number;removed?:number;target:OverviewTarget}
export function outputRecords(agent:Agent, source:ProducedSnapshot):OverviewOutputRecord[] {
  const projectId=agent.workingIn?.projectId || agent.projectIds?.[0];
  const place=source.where?.branch || 'Branch unknown';
  const items:OverviewOutputRecord[]=[];
  // Plain words (ACH-77): "not committed yet", and where; the line counts are their own fields.
  if(source.uncommitted?.files)items.push({id:`diff:${source.where?.folder||agent.id}`,kind:'diff',title:`${source.uncommitted.files} ${source.uncommitted.files===1?'file':'files'} not committed yet`,detail:`on ${place}${source.where?.own?'':' · shared checkout, attribution unknown'}`,at:source.at,files:source.uncommitted.files,added:source.uncommitted.added,removed:source.uncommitted.removed,target:{kind:'diff',agentId:agent.id}});
  for(const c of source.commits??[])items.push({id:`commit:${source.where?.folder}:${c.hash}`,kind:'commit',title:c.subject,detail:`Commit ${c.hash.slice(0,7)}`,at:c.at,target:{kind:'commit',projectId,hash:c.hash}});
  for(const w of source.walkthroughs??[])items.push({id:`walkthrough:${agent.id}:${w.id}`,kind:'walkthrough',title:w.title,detail:`Walkthrough`,at:w.createdAt,target:{kind:'walkthrough',agentId:agent.id,id:w.id,title:w.title}});
  for(const r of source.reports??[])items.push({id:`report:${r.messageId}`,kind:'report',title:r.summary,detail:`${agent.name}’s report to ${r.toName} · ${r.outcome}`,at:r.at,outcome:r.outcome,target:{kind:'report',conversationId:r.conversationId}});
  return items;
}

/** What was produced, counted, for the section's label: "2 commits · 9 files · 1 walkthrough · 1 report". */
export function producedSummary(items:readonly Pick<OverviewOutputRecord,'kind'|'files'>[]):string {
  const count=(kind:OverviewOutputRecord['kind'])=>items.filter(i=>i.kind===kind).length;
  const files=items.reduce((sum,i)=>sum+(i.kind==='diff'?i.files??0:0),0);
  const part=(n:number,one:string,many:string)=>n?`${n} ${n===1?one:many}`:'';
  return [part(count('commit'),'commit','commits'),part(files,'file','files'),part(count('walkthrough'),'walkthrough','walkthroughs'),part(count('report'),'report','reports')].filter(Boolean).join(' · ');
}

/** A team shares commit objects across worktrees. Show one hash, with honest source attribution. */
export function overviewOutputRecords(agents:Agent[], snapshots:Record<string,ProducedSnapshot>, team:boolean):OverviewOutputRecord[] {
  const found=new Map<string,OverviewOutputRecord>();
  const branches=new Map<string,Map<string,string>>();
  for(const agent of agents){
    const source=snapshots[agent.id];if(!source)continue;
    for(const item of outputRecords(agent,source)){
      const target=item.target;
      const key=team&&target.kind==='commit'?`commit:${target.hash}`
        :team&&target.kind==='walkthrough'?`walkthrough:${target.id}`:item.id;
      if(!found.has(key))found.set(key,{...item,id:key});
      if(team&&target.kind==='commit'&&source.where?.own){
        if(!branches.has(key))branches.set(key,new Map());
        branches.get(key)!.set(agent.id,agent.name);
      }
    }
  }
  for(const [key,namesByAgent] of branches){
    const item=found.get(key)!;
    if(item.target.kind!=='commit')continue;
    const names=[...namesByAgent.values()];
    // The API does not provide authorship. Branch ownership is known; the author is not.
    item.detail=`Commit ${item.target.hash.slice(0,7)} · ${names.length===1?`${names[0]}’s branch`:`Branches: ${names.join(', ')}`}`;
  }
  return [...found.values()].sort((a,b)=>b.at-a.at).slice(0,12);
}
