import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import test from 'node:test';
import {
  nativeRestartDependencies, type RestartCommand,
  RestartSlot, beforeRestartQuit, compareRestartMail, readRestartState, readinessProblem, snapshotRestartMail,
  type RestartArtifact, type RestartDependencies, type RestartEvidence, type RestartHealth, type RestartPlan, type RestartReceipt,
  type RestartReady, type RestartSlotOptions,
  screenUnlocked,
} from '../server/restartSlot.ts';
import { tempDir } from './helpers.ts';

const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40);
const signature = { authority: 'PodCode Dev', requirement: 'designated => identifier "com.agentscode.app" and certificate leaf = H"fake-test-only"' };
const healthy: RestartHealth = { ok: true, busyAgents: 0, queued: 0, window: true, askingUser: 0, held: 0 };
const initialMail = () => ({ conversations: [{ id: 'open', stopped: false }, { id: 'stopped', stopped: true }], messages: [{ id: 'm', conversationId: 'open', status: 'queued', text: 'durable', fromAgentId: 'a', toAgentId: 'b' }] });
function fixture() {
  const root = tempDir('restart-slot');
  const options: RestartSlotOptions = { repo: path.join(root,'repo'), dataDir: path.join(root,'data'), appPath: path.join(root,'installed.app'), runtime: process.execPath, pollMs: 10, stableMs: 10, waitMs: 1000, grantsWaitMs: 120 };
  for (const dir of [options.repo,options.dataDir,options.appPath]) fs.mkdirSync(dir,{recursive:true});
  let now = 1000, main = A;
  let ready: RestartReady = { health: { ...healthy }, unlocked: true, building: false };
  let served = { commit: A.slice(0,7), health: { ...healthy } as RestartHealth | null };
  let mail = initialMail(), render: RestartEvidence = { ok: true, detail: '#root text exists' }, grants: RestartEvidence = { ok: true, detail: 'No tccd match failures' };
  const calls: string[] = [], builds: string[] = [], barriers: RestartReceipt[] = [];
  let onPause: (() => void) | undefined, onBuild: ((sha: string) => void) | undefined, onBackup: (() => void) | undefined, afterMail: (() => void) | undefined;
  let restarts = 0;
  const deps: RestartDependencies = {
    now: () => now,
    pause: async ms => { calls.push('pause:'+ms); now += ms; onPause?.(); },
    latestMain: async () => main,
    build: async (sha, dir) => {
      calls.push('build:'+sha); builds.push(sha); onBuild?.(sha);
      const appPath = path.join(dir,sha+'.app'); fs.mkdirSync(appPath,{recursive:true});
      return { commit: sha, appPath, sourcePath: options.repo, signature: { ...signature } };
    },
    bundle: async () => ({ok:true,detail:'bundle guard passed'}),
    ready: async () => ready,
    signature: async () => ({ ...signature }),
    backup: async (_from,to) => { calls.push('backup'); fs.mkdirSync(to); onBackup?.(); },
    mail: async () => { calls.push('mail-before'); return snapshotRestartMail(mail,now); },
    restart: async plan => {
      const before = await beforeRestartQuit(options,plan,deps); barriers.push(before); fs.writeFileSync(plan.beforePath,JSON.stringify(before));
      if (!before.ok) return {code:1,detail:'deferred'};
      calls.push('quit'); restarts++;
      now += 1; served = {commit:plan.target.slice(0,7),health:{...healthy}};
      calls.push('mail-after');
      const after = { ...compareRestartMail(before.mail!,mail), at:now, target:plan.target };
      fs.writeFileSync(plan.afterPath,JSON.stringify(after));
      afterMail?.(); // A later user Stop must not contaminate the immediate receipt.
      return {code:0,detail:'fake restart completed'};
    },
    served: async () => served,
    render: async () => {calls.push('render');return render;},
    grants: async () => {calls.push('grants');return grants;},
  };
  const slot = new RestartSlot(options,deps);
  return {root,options,deps,slot,calls,builds,barriers,
    setMain: (v:string)=>{main=v;}, setReady: (v:Partial<RestartReady>)=>{ready={...ready,...v};},
    setMail: (v:ReturnType<typeof initialMail>)=>{mail=v;}, setRender: (v:RestartEvidence)=>{render=v;}, setGrants: (v:RestartEvidence)=>{grants=v;},
    onPause:(fn:()=>void)=>{onPause=fn;}, onBuild:(fn:(sha:string)=>void)=>{onBuild=fn;}, onBackup:(fn:()=>void)=>{onBackup=fn;}, afterMail:(fn:()=>void)=>{afterMail=fn;},
    restarts:()=>restarts, now:()=>now,
  };
}

test('a restart request persists a private checklist and coalesces until it completes', async () => {
  const f=fixture(),requested=f.slot.request();
  assert.equal(f.slot.request().id,requested.id);
  assert.equal(readRestartState(f.options)?.phase,'queued');
  assert.equal(fs.statSync(path.join(f.options.dataDir,'restart-slot','state.json')).mode & 0o777,0o600);
  const state=await f.slot.run();
  assert.equal(state.phase,'complete');
  assert.equal(f.restarts(),1);
  assert.equal(new RestartSlot(f.options,f.deps).status()?.phase,'complete');
  assert.ok(Object.values(state.checks).every(check=>check.status==='passed'));
  assert.ok(fs.existsSync(state.plan!.backupPath));
  assert.notEqual(f.slot.request().id,requested.id,'a finished slot can accept the next explicit request');
});

test('main moving during build and the final barrier retargets and builds each commit once', async () => {
  const f=fixture();
  f.onBuild(sha=>{if(sha===A)f.setMain(B);});
  let backedUp=false;
  f.onBackup(()=>{if(!backedUp){backedUp=true;f.setMain(C);}});
  f.slot.request();const result=await f.slot.run();
  assert.equal(result.phase,'complete');
  assert.equal(result.target,C);
  assert.deepEqual(f.builds,[A,B,C]);
  assert.equal(f.restarts(),1,'no old target is quit/installed');
  assert.equal(f.barriers[0].ok,false);assert.equal(f.barriers[0].latest,C);
  assert.equal(f.barriers.at(-1)?.target,C);
});

for(const [name,gate] of [
  ['queued mail',{health:{...healthy,queued:1}}],
  ['working agents',{health:{...healthy,busyAgents:1}}],
  ['unanswered health',{health:null}],
  ['unknown queued count',{health:{...healthy,queued:-1}}],
  ['unsigned-in window',{health:{...healthy,window:false}}],
  ['locked screen',{unlocked:false}],
  ['unknown screen state',{unlocked:null}],
  ['other desktop build',{building:true}],
] as const) test(`waits without quitting while ${name}`,async()=>{
  const f=fixture();f.setReady(gate);let checks=0;
  f.onPause(()=>{if(++checks===3)f.setReady({health:{...healthy},unlocked:true,building:false});});
  f.slot.request();const result=await f.slot.run();
  assert.equal(result.phase,'complete');assert.equal(f.restarts(),1);
  assert.ok(f.calls.slice(0,f.calls.indexOf('mail-before')).filter(c=>c.startsWith('pause')).length>=3);
});

test('snapshots bracket quit/start immediately, not the idle wait or delayed grants probe',async()=>{
  const f=fixture();f.setReady({health:{...healthy,busyAgents:1}});
  f.onPause(()=>{f.setReady({health:{...healthy}});f.setMail({...initialMail(),messages:[...initialMail().messages,{...initialMail().messages[0],id:'arrived-during-wait'}]});});
  f.afterMail(()=>f.setMail({conversations:[{id:'open',stopped:true}],messages:[]}));
  f.slot.request();const result=await f.slot.run();assert.equal(result.phase,'complete');
  const at=f.calls.indexOf('quit');assert.equal(f.calls[at-1],'mail-before');assert.equal(f.calls[at+1],'mail-after');
  assert.equal(Object.keys(f.barriers.at(-1)!.mail!.live).length,2);
  assert.ok(f.calls.indexOf('grants')>f.calls.indexOf('mail-after'));
  assert.match(result.checks.mail_after!.detail,/2 live messages/);
});

for(const check of ['bundle','signature','render','grants'] as const)test(`${check} failure never reports success`,async()=>{
  const f=fixture();
  if(check==='bundle')f.deps.bundle=async()=>({ok:false,detail:'two React copies'});
  if(check==='signature')f.deps.signature=async()=>({authority:'Other',requirement:'changed'});
  if(check==='render')f.setRender({ok:false,detail:'#root blank'});
  if(check==='grants')f.setGrants({ok:false,detail:'tccd requirement failure'});
  f.slot.request();const result=await f.slot.run();assert.equal(result.phase,'needs_attention');
  assert.equal(new RestartSlot(f.options,f.deps).status()?.error,result.error);
  if(check==='bundle'||check==='signature')assert.equal(f.restarts(),0);
});

test('a failed build is recorded and not rerun by worker reload',async()=>{
  const f=fixture();let attempts=0;f.deps.build=async()=>{attempts++;throw Error('build failed')};
  f.slot.request();assert.equal((await f.slot.run()).phase,'needs_attention');
  assert.equal((await new RestartSlot(f.options,f.deps).run()).phase,'needs_attention');assert.equal(attempts,1);
});

test('unknown gates time out boundedly with installed app untouched',async()=>{
  const f=fixture();f.setReady({unlocked:null});f.slot.request();
  const state=await f.slot.run();assert.equal(state.phase,'needs_attention');assert.match(state.error!,/bounded wait/);assert.equal(f.restarts(),0);
});

test('a crash after quit intent does not repeat a destructive operation without receipts',async()=>{
  const f=fixture();f.slot.request();
  const file=path.join(f.options.dataDir,'restart-slot','state.json');const raw=JSON.parse(fs.readFileSync(file,'utf8'));raw.phase='restarting';fs.writeFileSync(file,JSON.stringify(raw));
  const result=await new RestartSlot(f.options,f.deps).run();assert.equal(result.phase,'needs_attention');assert.equal(f.restarts(),0);assert.match(result.error!,/without post-start evidence/);
});

test('a completed post-start receipt resumes verification after worker reload without a second quit',async()=>{
  const f=fixture();f.slot.request();const result=await f.slot.run();assert.equal(result.phase,'complete');
  const file=path.join(f.options.dataDir,'restart-slot','state.json');const raw=JSON.parse(fs.readFileSync(file,'utf8'));raw.phase='restarting';delete raw.restartedAt;delete raw.checks.restart;delete raw.checks.mail_before;fs.writeFileSync(file,JSON.stringify(raw));
  const reloaded=await new RestartSlot(f.options,f.deps).run();assert.equal(reloaded.phase,'complete');assert.equal(f.restarts(),1);
});

test('post-start verification rejects missing window, changed commit or cancelled mail',async()=>{
  for(const failure of ['window','commit','mail']as const){
    const f=fixture();f.slot.request();
    if(failure==='window')f.deps.served=async()=>({commit:A.slice(0,7),health:{...healthy,window:false}});
    if(failure==='commit')f.deps.served=async()=>({commit:'1234567',health:{...healthy}});
    if(failure==='mail')f.deps.restart=async plan=>{fs.writeFileSync(plan.beforePath,JSON.stringify({ok:true,at:f.now(),target:plan.target,mail:snapshotRestartMail(initialMail(),f.now()),detail:'before'}));fs.writeFileSync(plan.afterPath,JSON.stringify({ok:false,at:f.now(),target:plan.target,detail:'message cancelled'}));return{code:0,detail:'script exited0'}};
    const result=await f.slot.run();assert.equal(result.phase,'needs_attention',failure);
  }
});

test('mail verification uses identities/content, catches losses and allows only delivery recovery',()=>{
  const raw=initialMail(),before=snapshotRestartMail(raw,1);
  assert.equal(compareRestartMail(before,{...raw,messages:[{...raw.messages[0],status:'delivering',redelivered:true}]}).ok,true);
  assert.equal(compareRestartMail(before,{...raw,messages:[{...raw.messages[0],status:'cancelled'}]}).ok,false);
  assert.equal(compareRestartMail(before,{...raw,messages:[]}).ok,false);
  assert.equal(compareRestartMail(before,{...raw,conversations:[]}).ok,false);
  assert.equal(compareRestartMail(before,{...raw,messages:[{...raw.messages[0],text:'modified'}]}).ok,false);
  assert.equal(compareRestartMail(before,{...raw,messages:[{status:'queued',id:'m',toAgentId:'b',fromAgentId:'a',text:'durable',conversationId:'open'}]}).ok,true,'JSON key ordering is not content');
  assert.throws(()=>snapshotRestartMail({},1),/missing or malformed/);
});

test('malformed persistent state fails closed, without overwriting the journal',()=>{
  const f=fixture(),dir=path.join(f.options.dataDir,'restart-slot');fs.mkdirSync(dir);const file=path.join(dir,'state.json');fs.writeFileSync(file,'{"version":99}');
  assert.throws(()=>f.slot.request(),/Invalid restart-slot state/);assert.equal(fs.readFileSync(file,'utf8'),'{"version":99}');
});

test('shell hook brackets only the real managed quit/start, with no shell evaluation',()=>{
  const script=fs.readFileSync(new URL('../scripts/restart-desktop.sh',import.meta.url),'utf8');
  assert.ok(script.indexOf('slot_hook --before-quit')<script.indexOf('running && osascript'));
  assert.ok(script.indexOf('slot_hook --after-start')>script.indexOf('open "$APP"\n  i=0;'));
  assert.ok(script.indexOf('slot_hook --after-start')<script.indexOf('while [ "$i" -lt 180 ]'));
  assert.match(script,/"\$SLOT_RUNTIME" "\$SLOT_ENTRY" "\$1" "\$SLOT_PLAN"/);
  assert.equal(readinessProblem({health:{...healthy,queued:-1},unlocked:true,building:false}), 'Health or queue state is unknown.');
});

test('native adapter uses fixed bounded argv, checks stderr signatures, and removes its headless profile',async t=>{
  const f=fixture();fs.mkdirSync(path.join(f.options.repo,'node_modules'));let failGuard=false;const calls:{bin:string;args:string[];timeout:number;env?:NodeJS.ProcessEnv;cap?:number}[]=[];let profile='';
  const execute:RestartCommand=async(bin,args,_cwd,timeout,env,cap)=>{
    calls.push({bin,args,timeout,env,cap});
    if(bin==='git'&&args.includes('rev-parse'))return{code:0,stdout:A+'\n',stderr:''};
    if(bin==='git'&&args[0]==='worktree'){
      const dir=args[3];const dist=path.join(dir,'release','mac-arm64','PodCode.app','Contents','Resources','app','out','dist');fs.mkdirSync(dist,{recursive:true});fs.writeFileSync(path.join(dist,'build.json'),JSON.stringify({commit:A.slice(0,7)}));
    }
    if(bin.endsWith('codesign')){
      if(args.includes('-dvv'))return{code:0,stdout:'',stderr:'Identifier=com.agentscode.app\nAuthority=PodCode Dev\n'};
      if(args.includes('-r-'))return{code:0,stdout:'',stderr:signature.requirement+'\n'};
    }
    if(bin.endsWith('ioreg'))return{code:0,stdout:'<key>CGSSessionScreenIsLocked</key><false/>',stderr:''};
    if(bin.endsWith('log'))return{code:0,stdout:'Timestamp Process\n',stderr:''};
    if(args.includes('--dump-dom')){
      profile=args.find(arg=>arg.startsWith('--user-data-dir='))!.split('=').slice(1).join('=');
      return{code:0,stdout:'<!doctype html><body><div id="root"><main>Waiting for the PodCode server</main></div><script>not counted</script></body>',stderr:''};
    }
    if(failGuard&&args.includes('post'))return{code:1,stdout:'',stderr:'two React copies'};
    return{code:0,stdout:'',stderr:''};
  };
  t.mock.method(globalThis,'fetch',async()=>new Response(JSON.stringify(healthy)));
  const deps=nativeRestartDependencies(f.options,execute);
  assert.equal(await deps.latestMain(),A);
  assert.deepEqual(await deps.signature(f.options.appPath),signature,'codesign diagnostics on stderr are retained');
  const artifact=await deps.build(A,f.root);
  assert.equal(artifact.commit,A);
  assert.equal(fs.realpathSync(path.join(artifact.sourcePath,'node_modules')),fs.realpathSync(path.join(f.options.repo,'node_modules')));
  assert.equal((await deps.bundle(artifact)).ok,true);
  failGuard=true;await assert.rejects(deps.bundle(artifact),/two React copies/);failGuard=false;
  const ready=await deps.ready();assert.equal(readinessProblem(ready),null);
  assert.equal((await deps.render()).ok,true);assert.ok(profile);assert.equal(fs.existsSync(profile),false,'only the new headless profile is removed');
  assert.equal((await deps.grants(Date.now())).ok,true);
  assert.ok(calls.every(call=>call.timeout>0&&call.timeout<=24*60*60_000));
  assert.ok(calls.some(call=>call.args.includes('dist:mac')));
  assert.ok(calls.some(call=>call.args.includes('--dump-dom')&&call.cap===1024*1024));
});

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
});

test('concurrent stale-lock contenders cannot replace the newly acquired worker lease',async t=>{
  const f=fixture();f.slot.request();const lock=path.join(f.options.dataDir,'restart-slot','worker.lock');fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock,'owner.json'),JSON.stringify({pid:2147483647,start:'dead',nonce:'stale-test-owner'}));
  let second:Promise<boolean>|undefined,interleaved=false;
  const original=fs.readFileSync;
  t.mock.method(fs,'readFileSync',((...args:Parameters<typeof fs.readFileSync>)=>{
    const data=Reflect.apply(original,fs,args);
    if(!interleaved&&String(args[0])===path.join(lock,'owner.json')){
      interleaved=true;
      // A second process could have read the stale owner at exactly this boundary.
      // It must fail the acquisition guard, not rename the first worker's new lock.
      second=new RestartSlot(f.options,f.deps).run().then(()=>false,()=>true);
    }
    return data;
  }) as typeof fs.readFileSync);
  const first=await f.slot.run();
  assert.equal(first.phase,'complete');assert.equal(await second,true,'one contender is refused');assert.equal(f.restarts(),1);
  assert.equal(fs.existsSync(lock),false);assert.equal(fs.existsSync(lock+'.guard'),false);
});

test('an interrupted acquisition guard fails closed rather than guessing it safe to steal',async()=>{
  const f=fixture();f.slot.request();const guard=path.join(f.options.dataDir,'restart-slot','worker.lock.guard');fs.writeFileSync(guard,'interrupted acquisition');
  await assert.rejects(f.slot.run(),/already has a worker/);assert.equal(f.restarts(),0);assert.equal(f.slot.status()?.phase,'queued');
});

// ACH-243: macOS writes CGSSessionScreenIsLocked only while the screen is locked. Reading its absence
// as "unknown" kept every restart waiting for an unlock that had happened ("Screen is locked or lock
// state is unknown." from 21:48 on 2026-12-04). Shaped like `ioreg -n Root -d1 -a` on macOS 26.
function ioregXml(o: { consoleLocked?: boolean; screenLocked?: boolean; onConsole?: boolean; noUsers?: boolean }): string {
  const flag = (key: string, value: boolean | undefined) => (value === undefined ? '' : `\t<key>${key}</key>\n\t<${value}/>\n`);
  const user = o.noUsers ? '' : `\t\t<dict>\n${flag('CGSSessionScreenIsLocked', o.screenLocked)}\t\t\t<key>kCGSSessionOnConsoleKey</key>\n\t\t\t<${o.onConsole ?? true}/>\n\t\t\t<key>kCGSSessionUserNameKey</key>\n\t\t\t<string>user</string>\n\t\t\t<key>kCGSessionLoginDoneKey</key>\n\t\t\t<true/>\n\t\t</dict>\n`;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n${flag('IOConsoleLocked', o.consoleLocked)}\t<key>IOConsoleUsers</key>\n\t<array>\n${user}\t</array>\n\t<key>IOKitBuildVersion</key>\n\t<string>Darwin</string>\n</dict>\n</plist>\n`;
}

test('the screen counts as unlocked when no lock flag says otherwise and someone is at the console (ACH-243)', () => {
  // This Mac, unlocked: IOConsoleLocked false, and no CGSSessionScreenIsLocked at all.
  assert.equal(screenUnlocked(ioregXml({ consoleLocked: false }), true), true);
  // Locked, by either flag.
  assert.equal(screenUnlocked(ioregXml({ consoleLocked: true, screenLocked: true }), true), false);
  assert.equal(screenUnlocked(ioregXml({ consoleLocked: true }), true), false);
  assert.equal(screenUnlocked(ioregXml({ screenLocked: true }), true), false, 'an older macOS without IOConsoleLocked');
  assert.equal(screenUnlocked(ioregXml({ screenLocked: false }), true), true);
  assert.equal(screenUnlocked(ioregXml({}), true), true, 'no lock key at all, user on the console');
  // Not known: the login window or a switched-away session, and ioreg failing.
  assert.equal(screenUnlocked(ioregXml({ consoleLocked: false, onConsole: false }), true), null);
  assert.equal(screenUnlocked(ioregXml({ consoleLocked: false, noUsers: true }), true), null);
  assert.equal(screenUnlocked(ioregXml({ screenLocked: false, onConsole: false }), true), true, 'said unlocked outright');
  assert.equal(screenUnlocked(ioregXml({ consoleLocked: false }), false), null);
  assert.equal(screenUnlocked('', true), null);
  // With the screen unlocked and all else ready, nothing holds the restart back.
  const health = { ok: true, busyAgents: 0, queued: 0, window: true };
  assert.equal(readinessProblem({ health, unlocked: screenUnlocked(ioregXml({ consoleLocked: false }), true), building: false }), null);
  assert.equal(readinessProblem({ health, unlocked: screenUnlocked(ioregXml({ consoleLocked: true }), true), building: false }), 'Screen is locked or lock state is unknown.');
  // The native readiness reads the lock through it.
  assert.match(fs.readFileSync(new URL('../server/restartSlot.ts', import.meta.url), 'utf8'), /const unlocked = screenUnlocked\(lock\.stdout, lock\.code === 0\);/);
});

test('on a Mac with a user at the console, the real ioreg says locked or unlocked, never unknown (ACH-243)', { skip: process.platform !== 'darwin' }, () => {
  const out = spawnSync('/usr/sbin/ioreg', ['-n', 'Root', '-d1', '-a'], { encoding: 'utf8', timeout: 10_000 });
  if (out.status !== 0 || !/<key>kCGSSessionOnConsoleKey<\/key>\s*<true\s*\/>/.test(out.stdout)) return; // a headless runner: nobody at the console
  assert.notEqual(screenUnlocked(out.stdout, true), null);
});
