// ACH-555: filesystem semantics are in r14_ach555/storage.rs; routes run on native core.
// The two Node instrumentation cases remain pending an explicit retirement decision.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {scanStorage,type StorageSource} from '../server/storage.ts';
import {startRust,replaceStandIn} from './contract/target.ts';
import {ensureRustTestBinaries} from './rustTestBinaries.ts';
await ensureRustTestBinaries();

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'podcode-storage-'));
  const source: StorageSource = { dataDir: root, worktreesRoot: path.join(root, 'worktrees'), agents: [{ id: 'a', name: 'A', role: 'dev', worktree: null }] };
  const file = async (rel: string, size = 8192) => { const p = path.join(root, rel); await fs.mkdir(path.dirname(p), { recursive: true }); await fs.writeFile(p, Buffer.alloc(size, 1)); return p; };
  return { root, source, file, close: () => fs.rm(root, { recursive: true, force: true }) };
}

test('a wide directory streams bounded batches without retaining ordinary file identities', async t => {
  const f = await fixture();
  try {
    for (let i = 0; i < 64; i++) await f.file(`wide/file-${i}`, 1);
    const opendir = fs.opendir, lstat = fs.lstat;
    let yielded = 0, measured = 0, peakAhead = 0, identityReads = 0;
    t.mock.method(fs, 'opendir', async (folder: string) => {
      const dir = await opendir(folder);
      if (path.basename(folder) !== 'wide') return dir;
      return { async *[Symbol.asyncIterator]() {
        for await (const entry of dir) {
          peakAhead = Math.max(peakAhead, ++yielded - measured);
          yield entry;
        }
      } };
    });
    t.mock.method(fs, 'lstat', async (file: string) => {
      const stat = await lstat(file);
      if (!stat.isFile()) return stat;
      measured++;
      return new Proxy(stat, { get(target, key) {
        if (key === 'ino' || key === 'dev') identityReads++;
        return Reflect.get(target, key);
      } });
    });
    assert.equal((await scanStorage(f.source)).status, 'complete');
    assert.equal(measured, 64);
    assert.equal(identityReads, 0);
    assert.ok(peakAhead <= 8, `entries buffered ahead of measurement: ${peakAhead}`);
  } finally { t.mock.restoreAll(); await f.close(); }
});

test('an unreadable subtree is partial, not silently zero, and I/O concurrency stays bounded', async t => {
  const f = await fixture();
  try {
    for (let i = 0; i < 40; i++) await f.file(`agents/a/workspace/file-${i}`, 4096);
    const original = fs.lstat;
    let pending = 0, peak = 0;
    t.mock.method(fs, 'lstat', async (...args: Parameters<typeof fs.lstat>) => {
      pending++; peak = Math.max(peak, pending);
      try {
        await new Promise<void>(resolve => setImmediate(resolve));
        if (String(args[0]).endsWith('file-5')) throw Object.assign(new Error('fixture denied'), { code: 'EACCES' });
        return await original(...args);
      } finally { pending--; }
    });
    const result = await scanStorage(f.source);
    assert.equal(result.status, 'partial'); assert.equal(result.errors, 1);
    assert.ok(peak > 1 && peak <= 8, `peak=${peak}`);
    assert.ok(result.agents[0].workspace > 0);
  } finally { t.mock.restoreAll(); await f.close(); }
});


test('Reveal accepts only known managed folders and rejects symlink escapes and arbitrary paths',async()=>{
 let log='';const t=await startRust({seed:(_data,run)=>{
  log=path.join(run,'opened.jsonl');const script='#!/bin/sh\nprintf \'%s\\n\' "$1" >> '+"'"+log.replaceAll("'","'\\''")+"'"+'\n';
  for(const name of ['open','xdg-open','explorer.exe'])replaceStandIn(run,name,script);
 }});const outside=await fs.mkdtemp(path.join(os.tmpdir(),'ach555-reveal-'));
 try{
  const a=await t.api.createAgent({name:'A',engine:'claude',projectId:null});
  const post=(body:unknown)=>t.http('POST','/api/storage/reveal',body);
  assert.equal((await post({target:'backups'})).status,404);assert.equal((await post({path:outside})).status,400);assert.equal((await post({agentId:'../outside'})).status,404);
  const home=path.join(t.home,'agents',a.id);await fs.rm(home,{recursive:true,force:true});await fs.symlink(outside,home);
  assert.equal((await post({agentId:a.id})).status,403);assert.equal((await post({target:'data'})).status,200);
  assert.deepEqual((await fs.readFile(log,'utf8')).trim().split('\n'),[await fs.realpath(t.home)]);assert.equal((await t.http('GET','/api/storage')).status,200);
 }finally{await t.stop();await fs.rm(outside,{recursive:true,force:true});}
});

test('combined routes invalidate sizes after selected cleanup and require a separate empty-backups confirmation',async()=>{
 const t=await startRust();try{
  const a=await t.api.createAgent({name:'A',engine:'claude',projectId:null});const prefix=`agents/${a.id}/workspace`;
  const file=async(relative:string,size:number)=>{const p=path.join(t.home,relative);await fs.mkdir(path.dirname(p),{recursive:true});await fs.writeFile(p,Buffer.alloc(size,1));};
  await file(`${prefix}/package.json`,2);await file(`${prefix}/node_modules/bundle`,16384);await file(`${prefix}/dist/bundle`,8192);await file('backups/user-kept/file',4096);
  const before=await t.api.call('GET','/api/storage'),{candidates}=await t.api.call('GET','/api/storage/cleanup/candidates');assert.equal(candidates.length,2);
  const chosen=candidates.find((c:any)=>c.relPath.endsWith('node_modules'));assert.ok(chosen);
  const response=await t.http('POST','/api/storage/cleanup',{ids:[chosen.id]});assert.equal(response.status,200,response.text);const result=response.json;
  assert.equal(result.removed.length,1);assert.equal(result.freedBytes,0);assert.ok(result.backupDir);await assert.rejects(fs.stat(path.join(t.home,prefix,'node_modules')));assert.ok((await fs.stat(path.join(t.home,prefix,'dist'))).isDirectory());
  const after=await t.api.call('GET','/api/storage');assert.ok(after.agents.find((x:any)=>x.id===a.id).workspace<before.agents.find((x:any)=>x.id===a.id).workspace);assert.ok(after.shared.backups>before.shared.backups);
  assert.equal((await t.http('POST','/api/storage/backups/empty',{confirm:false})).status,400);assert.ok((await fs.stat(result.backupDir)).isDirectory());
  assert.equal((await t.http('POST','/api/storage/backups/empty',{confirm:true})).status,200);assert.ok((await fs.stat(path.join(t.home,'backups/user-kept/file'))).isFile());await assert.rejects(fs.stat(result.backupDir));
  const emptied=await t.api.call('GET','/api/storage');assert.ok(emptied.shared.backups<after.shared.backups);
 }finally{await t.stop();}
});
