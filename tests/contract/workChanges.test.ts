// ACH-461: live TS WorkService oracle for core inspection and explicit cleanup. Scratch repos only.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { MergeRecords, WorkService } from '../../server/work.ts';
import type { Project } from '../../shared/types.ts';
import type { WorkTarget } from '../../shared/work.ts';
import { coreKind, start, type Target } from './target.ts';

function git(root: string, ...args: string[]): string {
  return execFileSync('git', ['-c','user.name=Contract','-c','user.email=contract@podcode.invalid','-c','commit.gpgsign=false','-c','core.hooksPath=/dev/null',...args], {
    cwd: root, encoding: 'utf8', stdio: ['ignore','pipe','pipe'],
    env: {...process.env, GIT_AUTHOR_DATE:'1700000000 +0000', GIT_COMMITTER_DATE:'1700000000 +0000'},
  }).trim();
}
function commit(root: string, name: string, body: string): string {
  fs.writeFileSync(path.join(root,name),body);git(root,'add','--',name);git(root,'commit','-qm',name);return git(root,'rev-parse','HEAD');
}
function oracle(data: string, agentsDir: string): WorkService {
  return new WorkService(new MergeRecords(path.join(data,'work')), {agents:()=>[],messages:()=>[],agentsDir,dataDir:data,knownRef:()=>false});
}
async function expected(run: () => unknown | Promise<unknown>): Promise<{status:number;text:string}> {
  try {return {status:200,text:JSON.stringify(await run())};}
  catch(e) {const err=e as Error & {status?:number};return {status:err.status??500,text:JSON.stringify({error:err.message})};}
}
async function compare(t: Target, project: Project, svc: WorkService, target: WorkTarget, file?: string) {
  const query = new URLSearchParams({project:project.id,...target,...(file===undefined?{}:{path:file})});
  const want = await expected(()=>file===undefined?svc.changes(project,target):svc.diff(project,target,file));
  const got=await t.http('GET',`/api/work/${file===undefined?'changes':'diff'}?${query}`);
  assert.deepEqual({status:got.status,text:got.text},want,`${target.kind} ${target.id} ${file??''}`);
  return got;
}

test('Work inspection: exact TS bytes for commits, merges, listed checkouts, untracked files and refusals', async () => {
  const t=await start();
  try {
    const repo=t.dir('inspection');git(repo,'init','-qb','main');commit(repo,'base.txt','base\n');
    git(repo,'checkout','-qb','feat/merged');commit(repo,'merged.txt','merged\n');git(repo,'checkout','-q','main');git(repo,'merge','-q','--no-ff','feat/merged','-m','Merge feat/merged');
    const folder=path.join(t.dir('checkouts'),'open');git(repo,'worktree','add','-qb','feat/open',folder);commit(folder,'branch.txt','branch\n');
    const project=await t.api.addProject({path:repo});
    const svc=oracle(t.dir('oracle'),path.join(t.home,'agents'));
    const view=await svc.project(project,true);
    await t.http('GET',`/api/work?project=${project.id}&fresh=1`);
    const target:WorkTarget={kind:'branch',id:fs.realpathSync(folder)};
    assert.equal((await compare(t,project,svc,target)).json.basis,'branch');
    fs.symlinkSync(t.dir('deps'),path.join(folder,'node_modules'),'dir');
    assert.equal((await compare(t,project,svc,target)).json.basis,'branch','dependency links do not hide committed work');
    assert.ok(view.graph.length>=3,'the oracle exposes real commit rows');
    for(const chosen of [...view.graph.map(c=>({kind:'commit',id:c.hash})),{kind:'merge',id:view.merged[0].originalHash}] as WorkTarget[]) {
      const changes=await compare(t,project,svc,chosen);
      assert.equal(changes.status,200,JSON.stringify({chosen,answer:changes.json,merges:view.merged}));
      for(const file of changes.json.files) await compare(t,project,svc,chosen,file.path);
    }
    fs.writeFileSync(path.join(folder,'branch.txt'),'branch\nchanged\n');
    for(const name of ['empty.txt','new.txt','tab\tname.txt','line\nname.txt',':(glob)*.txt']) fs.writeFileSync(path.join(folder,name),name==='empty.txt'?'':'new\nlast');
    fs.writeFileSync(path.join(folder,'binary.bin'),Buffer.from([1,0,2]));
    const outside=path.join(t.dir('outside'),'secret.txt');fs.writeFileSync(outside,'must not be read');fs.symlinkSync(outside,path.join(folder,'linked.txt'));
    const header='--- /dev/null\n+++ "b/astral.txt"\n@@ -0,0 +1,1 @@\n+';
    fs.writeFileSync(path.join(folder,'astral.txt'),'x'.repeat(399999-header.length)+String.fromCodePoint(0x1d11e)+'tail');
    fs.writeFileSync(path.join(folder,'oversized.txt'),'z'.repeat(1024*1024+1));
    const changes=await compare(t,project,svc,target);assert.equal(changes.json.basis,'uncommitted');
    for(const file of changes.json.files) await compare(t,project,svc,target,file.path);
    assert.doesNotMatch((await compare(t,project,svc,target,'linked.txt')).text,/must not be read/);
    for(const chosen of [{kind:'branch',id:t.dir('unlisted')},{kind:'commit',id:'--output=oops'},{kind:'merge',id:'gone'}] as WorkTarget[]) await compare(t,project,svc,chosen);
    await compare(t,project,svc,target,'../secret.txt');
    const checkout=await svc.checkout(project,target.id);
    assert.equal((await t.http('GET',`/api/git/status?${new URLSearchParams({project:project.id,folder:target.id})}`)).json.root,checkout);
    assert.match((await t.http('GET',`/api/git/diff?${new URLSearchParams({project:project.id,folder:target.id,path:'branch.txt'})}`)).json.diff,/\+changed/);
    const denied=await t.http('GET',`/api/git/status?${new URLSearchParams({project:project.id,folder:t.dir('not-listed')})}`);
    assert.equal(denied.status,404);assert.equal(denied.text,JSON.stringify({error:'That branch is no longer in this project. Refresh Work.'}));
    for(let n=0;n<510;n++)fs.writeFileSync(path.join(folder,`${String(n).padStart(3,'0')}.txt`),'new\n');
    const capped=await compare(t,project,svc,target);assert.equal(capped.json.files.length,500);assert.equal(capped.json.truncated,true);
    await compare(t,project,svc,target,'509.txt');
    assert.equal(git(repo,'status','--porcelain'),'','the main checkout remains untouched');
  } finally {await t.stop();}
});

test('Work inspection: status and diff never invoke configured filters', async () => {
  const t=await start();
  try {
    const repo=t.dir('filtered');git(repo,'init','-qb','main');commit(repo,'base.txt','base\n');
    const folder=path.join(t.dir('filtered-checkouts'),'open');git(repo,'worktree','add','-qb','feat/filtered',folder);commit(folder,'filtered.txt','before\n');
    const project=await t.api.addProject({path:repo});
    const marker=path.join(t.dir('markers'),'filter');
    const script=path.join(t.dir('scripts'),'filter.sh');
    fs.writeFileSync(script,`#!/bin/sh\ntouch '${marker}'\ncat\n`,{mode:0o755});
    fs.writeFileSync(path.join(folder,'.gitattributes'),'filtered.txt filter=Review.With.Dots\n');
    git(repo,'config','filter.Review.With.Dots.clean',script);git(repo,'config','filter.Review.With.Dots.process',script);git(repo,'config','filter.Review.With.Dots.required','true');
    fs.writeFileSync(path.join(folder,'filtered.txt'),'after\n');
    const svc=oracle(t.dir('oracle'),path.join(t.home,'agents'));
    const target:WorkTarget={kind:'branch',id:fs.realpathSync(folder)};
    assert.equal((await compare(t,project,svc,target)).status,200);assert.equal((await compare(t,project,svc,target,'filtered.txt')).status,200);
    assert.equal(fs.existsSync(marker),false);
  } finally {await t.stop();}
});

function cleanupFixture(root:string, checkouts:string) {
  fs.mkdirSync(root,{recursive:true});fs.mkdirSync(checkouts,{recursive:true});root=fs.realpathSync(root);checkouts=fs.realpathSync(checkouts);
  const repo=path.join(root,'repo');fs.mkdirSync(repo);git(repo,'init','-qb','main');commit(repo,'base.txt','base\n');
  const folders:Record<string,string>={};
  for(const name of ['clean','dirty','linked','missing','locked','submodule']) {
    git(repo,'checkout','-qb',`feat/${name}`);commit(repo,`${name}.txt`,`${name}\n`);git(repo,'checkout','-q','main');git(repo,'merge','-q','--no-ff',`feat/${name}`,'-m',`Merge feat/${name}`);
    const folder=path.join(checkouts,name);git(repo,'worktree','add','-q',folder,`feat/${name}`);folders[name]=fs.realpathSync(folder);
  }
  fs.writeFileSync(path.join(folders.dirty,'dirty.txt'),'edited\n');
  fs.writeFileSync(path.join(folders.submodule,'.gitmodules'),'');
  const kept=path.join(root,'kept');fs.mkdirSync(kept);fs.writeFileSync(path.join(kept,'file'),'keep');fs.symlinkSync(kept,path.join(folders.linked,'node_modules'));
  fs.rmSync(folders.missing,{recursive:true});git(repo,'worktree','lock',folders.locked);
  git(repo,'branch','backup/keep');git(repo,'branch','fresh');
  const foreign=path.join(root,'foreign');git(repo,'worktree','add','-qb','feat/foreign',foreign,'feat/clean');folders.foreign=fs.realpathSync(foreign);
  const request={folders:Object.values(folders),branches:['feat/clean','feat/dirty','feat/linked','feat/missing','feat/locked','feat/submodule','main','backup/keep','fresh','feat/foreign'],forceFolders:[folders.foreign,folders.submodule]};
  return {repo,folders,kept,request,root,checkouts};
}

test('Work cleanup: TS bytes, fresh eligibility, second confirmation, locked/foreign folders and symlink targets', async () => {
  const t=await start();
  try {
    const actual=cleanupFixture(t.dir('actual'),path.join(t.home,'agents','fixture','workspace'));
    const reference=cleanupFixture(t.dir('reference'),path.join(t.dir('oracle-home'),'agents','fixture','workspace'));
    const project=await t.api.addProject({path:actual.repo});
    const refProject={...project,path:reference.repo};
    const svc=oracle(path.dirname(path.dirname(path.dirname(reference.checkouts))),path.dirname(path.dirname(reference.checkouts)));
    const normalized=(value:string,f:typeof actual)=>value.replaceAll(f.checkouts,'<CHECKOUTS>').replaceAll(f.root,'<FIXTURE>');
    const run=async (a:typeof actual.request,b:typeof reference.request) => {
      const want=await expected(()=>svc.cleanup(refProject,{projectId:project.id,...b}));
      const got=await t.http('POST','/api/work/cleanup',{projectId:project.id,...a});
      assert.equal(got.status,want.status);assert.equal(normalized(got.text,actual),normalized(want.text,reference));
      return got.json;
    };
    const first=await run(actual.request,reference.request);
    assert.deepEqual(first.removed.branches,['feat/clean','feat/linked','feat/missing']);
    assert.equal(fs.existsSync(actual.folders.dirty),true);assert.equal(fs.existsSync(actual.folders.foreign),true);assert.equal(fs.existsSync(actual.folders.locked),true);assert.equal(fs.existsSync(actual.folders.submodule),true);
    const second=await run({folders:[actual.folders.dirty],branches:['feat/dirty'],forceFolders:[actual.folders.dirty]}, {folders:[reference.folders.dirty],branches:['feat/dirty'],forceFolders:[reference.folders.dirty]});
    assert.deepEqual(second.removed.branches,['feat/dirty']);
    assert.equal(fs.readFileSync(path.join(actual.kept,'file'),'utf8'),'keep');
    // Removed rows never survive the Work cache, and a replay cannot remove anything else.
    const refreshed=await t.http('GET',`/api/work?project=${project.id}`);
    assert.ok(!refreshed.json.projects[0].cleanup.folders.some((f:{path:string})=>f.path===actual.folders.dirty));
    const replay=await run(actual.request,reference.request);assert.deepEqual(replay.removed,{folders:[],branches:[]});
  } finally {await t.stop();}
});

// ACH-N258: unlike the old TS cleanup runner, removal must blank clean/process filters too.
test('Work cleanup: a listed clean worktree is removed without executing its configured filter', {skip:coreKind()!=='rust'?'the guarded Rust cleanup runner':false}, async () => {
  const t=await start();
  try {
    const f=cleanupFixture(t.dir('filtered-cleanup'),path.join(t.home,'agents','fixture','workspace'));
    const project=await t.api.addProject({path:f.repo});
    const marker=path.join(t.dir('markers'),'remove-filter');
    const script=path.join(t.dir('scripts'),'clean.sh');
    fs.writeFileSync(script,`#!/bin/sh\ntouch '${marker}'\ncat\n`,{mode:0o755});
    const attributes=path.join(t.dir('attributes'),'global');fs.writeFileSync(attributes,'*.txt filter=Cleanup.Trap\n');
    git(f.repo,'config','core.attributesFile',attributes);git(f.repo,'config','filter.Cleanup.Trap.clean',script);git(f.repo,'config','filter.Cleanup.Trap.required','true');
    // Make Git read the unchanged bytes instead of accepting the index's cached stat data.
    fs.utimesSync(path.join(f.folders.clean,'clean.txt'),new Date(1700000000000),new Date(1700000000000));
    const result=await t.http('POST','/api/work/cleanup',{projectId:project.id,folders:[f.folders.clean],branches:['feat/clean']});
    assert.equal(result.status,200,result.text);assert.deepEqual(result.json.removed,{folders:[f.folders.clean],branches:['feat/clean']});
    assert.equal(fs.existsSync(marker),false,'neither status nor worktree remove may execute the filter');
  } finally {await t.stop();}
});
