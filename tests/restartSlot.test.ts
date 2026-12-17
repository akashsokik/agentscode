// ACH-555: shell integration remains in Node; restart state-machine vectors moved to native tests.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import test from 'node:test';
import { tempDir } from './helpers.ts';

test('shell hook brackets only the real managed quit/start, with no shell evaluation',()=>{
  const script=fs.readFileSync(new URL('../scripts/restart-desktop.sh',import.meta.url),'utf8');
  assert.ok(script.indexOf('slot_hook --before-quit')<script.indexOf('running && osascript'));
  assert.ok(script.indexOf('slot_hook --after-start')>script.indexOf('open "$APP"\n  i=0;'));
  assert.ok(script.indexOf('slot_hook --after-start')<script.indexOf('while [ "$i" -lt 180 ]'));
  assert.match(script,/"\$SLOT_RUNTIME" "\$SLOT_ENTRY" "\$1" "\$SLOT_PLAN"/);
})

test('managed shell hooks run after idle, before quit and immediately after open; a failed barrier never quits',async()=>{
  const root=tempDir('slot-shell'),bin=path.join(root,'bin'),events=path.join(root,'events'),running=path.join(root,'running');fs.mkdirSync(bin);
  const app=path.join(root,'installed.app'),build=path.join(root,'new.app');
  for(const dir of[app,build]){fs.mkdirSync(path.join(dir,'Contents','MacOS'),{recursive:true});fs.writeFileSync(path.join(dir,'Contents','MacOS','PodCode'),'test');fs.chmodSync(path.join(dir,'Contents','MacOS','PodCode'),0o755);fs.mkdirSync(path.join(dir,'Contents','Resources','app','out','dist'),{recursive:true});fs.writeFileSync(path.join(dir,'Contents','Resources','app','out','dist','build.json'),JSON.stringify({commit:'abcdef0'}));}
  const escaped=(file:string)=>'"'+file.replaceAll('"','\\"')+'"';
  const fakes:Record<string,string>={
    osascript:`case "$*" in *"is running"*) [ -e ${escaped(running)} ] && echo true || echo false ;; *quit*) echo quit >> ${escaped(events)}; rm -f ${escaped(running)} ;; esac`,
    curl:`case "$*" in *build.json*) echo '{"commit":"abcdef0"}' ;; *) echo '{"ok":true,"busyAgents":0,"queued":0,"window":true}' ;; esac`,
    open:`echo open >> ${escaped(events)}; touch ${escaped(running)}`,
    ditto:'cp -R "$1" "$2"',pgrep:'exit 1',
  };
  for(const[name,body]of Object.entries(fakes))fs.writeFileSync(path.join(bin,name),'#!/bin/sh\n'+body+'\n',{mode:0o755});
  const hook=path.join(root,'hook.mjs');fs.writeFileSync(hook,`import fs from 'node:fs'; const mode=process.argv[2];fs.appendFileSync(${JSON.stringify(events)},mode+'\\n');if(mode==='--before-quit'&&fs.existsSync(${JSON.stringify(path.join(root,'fail'))}))process.exit(1);`);
  const env={...process.env,PATH:bin+path.delimiter+process.env.PATH,PODCODE_APP:app,PODCODE_NEW_BUILD:build,PODCODE_PREV:path.join(root,'previous.app'),PODCODE_LOCK:path.join(root,'lock'),PODCODE_LEGACY_LOCK:path.join(root,'legacy'),PODCODE_TICK:'0.001',PODCODE_IDLE_CHECKS:'3'};
  // ACH-291 / ALL-N43: the managed restart has the same load budget as restartDesktop.test.ts.
  const run=()=>promisify(execFile)('/bin/sh',[path.join(import.meta.dirname,'..','scripts','restart-desktop.sh'),'--when-idle','--slot-hook',process.execPath,hook,'test-plan'],{env,timeout:120_000});
  fs.writeFileSync(running,'');await run();
  assert.deepEqual(fs.readFileSync(events,'utf8').trim().split('\n'),['--before-quit','quit','open','--after-start']);
  fs.writeFileSync(events,'');fs.writeFileSync(path.join(root,'fail'),'');
  await assert.rejects(run(), (error: NodeJS.ErrnoException & { killed?: boolean }) => error.code !== undefined && !error.killed);assert.equal(fs.readFileSync(events,'utf8').trim(),'--before-quit');assert.equal(fs.existsSync(running),true);
})
