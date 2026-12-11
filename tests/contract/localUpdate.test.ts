// ACH-456: update preflights only. No worker, installed app or rebuild is exercised here.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { start } from './target.ts';

test('local update: authenticated status and safe refusal are served without a restart', async () => {
  const t = await start();
  try {
    for (const method of ['GET','HEAD','POST']) {
      const denied = await t.http(method,'/api/update/local',method === 'POST' ? {} : undefined,{'x-podcode-user':''});
      assert.equal(denied.status,401);
      assert.equal(denied.headers.get('www-authenticate'),'PodCode-User');
    }
    assert.equal((await t.http('POST','/api/update/local',{}, {Origin:'https://foreign.invalid'})).status,403);
    for (const version of [undefined,'0.4.3','not-a-version']) {
      assert.equal((await t.http('GET',`/api/update/local?version=${version ?? ''}`)).text,'{"phase":"none","detail":""}');
      assert.equal((await t.http('POST','/api/update/local',{version})).text,JSON.stringify({phase:'failed',detail:"PodCode's own source is not one of the projects here, so it cannot build the update."}));
    }
    assert.equal((await t.http('HEAD','/api/update/local')).status,200);
    const oversized = await t.http('POST','/api/update/local',{version:'x'.repeat(2*1024*1024)});
    assert.equal(oversized.status,413);assert.equal(oversized.text,'{"error":"That upload is too large."}');
    for (const route of ['/API/UPDATE/LOCAL','/Api/update/local']) assert.equal((await t.http('GET',route)).status,404);
    assert.equal(fs.existsSync(path.join(t.home,'restart-slot')),false);
    assert.deepEqual((await t.api.superView()).log,[]);
  } finally { await t.stop(); }
});

test('local update: own-source refuses a missing restart slot and release preflights never start a build', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'podcode-update-contract-'));
  const assets = {dist:path.join(root,'dist'),public:path.join(root,'public'),demos:path.join(root,'demos')};
  const repo=path.join(root,'source');
  for (const p of [...Object.values(assets),path.join(repo,'scripts'),path.join(repo,'server')]) fs.mkdirSync(p,{recursive:true});
  fs.writeFileSync(path.join(repo,'scripts/restart-desktop.sh'),'#!/bin/sh\nexit 99\n');
  fs.writeFileSync(path.join(repo,'server/restartSlot.ts'),'// fixture only\n');
  const git=(...args:string[])=>execFileSync('git',['-c','user.name=Fixture','-c','user.email=fixture@podcode.invalid','-c','commit.gpgsign=false','-c','tag.gpgsign=false',...args],{cwd:repo,encoding:'utf8'}).trim();
  git('init','-q','-b','main');git('add','.');git('commit','-qm','fixture');git('tag','v1.0.0');
  const installed=git('rev-parse','HEAD');
  git('checkout','-qb','release');git('commit','-q','--allow-empty','-m','later release');git('tag','v2.0.0');git('checkout','-q','main');
  fs.writeFileSync(path.join(assets.dist,'build.json'),JSON.stringify({version:'1.0.0',commit:installed,date:'2026-12-11T00:00:00Z'}));
  const t=await start({assets});
  try {
    await t.api.addProject({path:repo});
    // ACH-464: reach the restart-slot check with a recognized own-source project. No version
    // preflight can short-circuit this request, and contract hosts have no real restart worker.
    const refused = await t.http('POST','/api/update/local',{});
    assert.equal(refused.status,200);
    assert.equal(refused.text,JSON.stringify({phase:'failed',detail:'The restart slot runs only in the PodCode app; it is not set up here.'}));
    assert.equal((await t.http('POST','/api/update/local',{version:'1.0.0'})).text,'{"phase":"current","detail":"This build already includes 1.0.0."}');
    assert.equal((await t.http('POST','/api/update/local',{version:'2.0.0'})).text,JSON.stringify({phase:'failed',detail:'Your local main does not include 2.0.0 yet. Pull main first, or download the release.'}));
    assert.equal(fs.existsSync(path.join(t.home,'restart-slot')),false);
    assert.deepEqual((await t.api.superView()).log,[]);
  } finally { await t.stop(); fs.rmSync(root,{recursive:true,force:true}); }
});
