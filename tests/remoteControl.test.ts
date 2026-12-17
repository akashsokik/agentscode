// ACH-555: literal recording-listener cases live in r14_ach555_remote_control.rs.
// These checks retain the HTTP authorization and secret/log boundaries on the native core.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { parsePairingLink } from '../shared/remote.ts';
import { startRust, freePort } from './contract/target.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';
import { device, turnOn, STANDS_FOR } from './contract/remoteDevice.ts';

await ensureRustTestBinaries();

const boot = () => startRust({env:{PODCODE_CONTRACT_REMOTE_LOOPBACK: STANDS_FOR}});

test('a pairing link is shown once, carries the code after #, expires, and is never logged or listed', async () => {
  const t = await boot();
  try {
    const port = await turnOn(t);
    const made = await t.http('POST', '/api/remote/pairing');
    assert.equal(made.status,201);
    const {link,expiresAt} = made.json;
    const parsed = parsePairingLink(link);
    assert.ok(parsed);
    assert.deepEqual({host:parsed.host,port:parsed.port},{host:STANDS_FOR,port});
    assert.match(link,new RegExp(`^podcode://100\\.64\\.0\\.7:${port}/pair#[A-Za-z0-9_-]{43}$`));
    assert.ok(expiresAt > Date.now() && expiresAt <= Date.now()+10*60*1000);
    const status = await t.http('GET','/api/remote');
    assert.deepEqual(status.json.pairing,{expiresAt});
    assert.ok(!status.text.includes(parsed.code),'the status never shows the code again');
    const log = () => fs.readFileSync(path.join(t.run!,'server.log'),'utf8');
    assert.ok(!log().includes(parsed.code),'never printed');
    const redeemed = await device(port,'POST','/api/remote/pair',{body:{code:parsed.code,name:'M3 laptop'}});
    assert.equal(redeemed.status,201,redeemed.text);
    assert.ok(redeemed.json.token);
    assert.ok(!log().includes(redeemed.json.token),'the token is never printed');
    await t.http('POST','/api/remote/pairing');
    assert.equal((await t.http('DELETE','/api/remote/pairing')).status,204);
    assert.equal((await t.http('GET','/api/remote')).json.pairing,null);
  } finally { await t.stop(); }
});

test("the Settings routes need the user's key", async () => {
  const t = await boot();
  try {
    for (const [method,url] of [['GET','/api/remote'],['PATCH','/api/remote'],['POST','/api/remote/pairing'],['DELETE','/api/remote/pairing'],['GET','/api/remote/devices'],['DELETE','/api/remote/devices/x'],['GET','/api/remote/local-network']]) {
      const without = await t.http(method,url,method==='GET'||method==='DELETE'?undefined:{enabled:true},{'x-podcode-user':''});
      assert.equal(without.status,401,`${method} ${url}: ${without.text}`);
    }
    assert.equal((await t.http('GET','/api/remote')).json.enabled,false);
  } finally { await t.stop(); }
});

test('concurrent HTTP settings changes retain both fields', async () => {
  const t = await boot();
  try {
    // A free initial port prevents a transient attempt to bind the default port.
    await t.http('PATCH','/api/remote',{port:await freePort()});
    const port=await freePort();
    const results=await Promise.all([t.http('PATCH','/api/remote',{port}),t.http('PATCH','/api/remote',{enabled:true})]);
    for (const r of results) assert.equal(r.status,200,r.text);
    const status=(await t.http('GET','/api/remote')).json;
    assert.equal(status.enabled,true);
    assert.equal(status.url,`http://${STANDS_FOR}:${port}`);
  } finally { await t.stop(); }
});
