// ACH-262: static parity using disposable asset roots, including dot-prefixed parent directories.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { start, type Target } from './target.ts';

// fetch adds cache directives to conditional requests; a raw client pins the HTTP cache contract.
async function conditional(t: Target, route: string, headers: Record<string, string>) {
  return new Promise<number>((resolve, reject) => {
    const req = http.get(t.base + route, { headers: { 'x-podcode-user': t.key, ...headers } }, res => { res.resume(); resolve(res.statusCode!); });
    req.once('error', reject);
  });
}

async function fixture(run: (t: Target, assets: { dist: string; public: string; demos: string }, root: string) => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-static-contract-'));
  const assets = { dist: path.join(root, '.assets/dist'), public: path.join(root, '.assets/public'), demos: path.join(root, '.assets/demos') };
  for (const dir of Object.values(assets)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(assets.dist, 'index.html'), '<!doctype html><main>contract shell</main>');
  fs.writeFileSync(path.join(assets.dist, 'app.js'), 'export const answer = 42;\n');
  // Node rounds fs.Stats.mtime to milliseconds; pin a carry across a second boundary.
  fs.utimesSync(path.join(assets.dist, 'app.js'), 1_796_499_000, 1_796_499_000.9996);
  fs.writeFileSync(path.join(assets.dist, 'browser-auth-sw.js'), '// built worker\n');
  fs.writeFileSync(path.join(assets.public, 'browser-auth-sw.js'), '// source worker\n');
  fs.mkdirSync(path.join(assets.dist, 'folder'));
  fs.writeFileSync(path.join(assets.dist, 'plain.txt'), 'linked asset');
  fs.symlinkSync('plain.txt', path.join(assets.dist, 'linked.js'));
  fs.mkdirSync(path.join(assets.demos, 'example'));
  fs.writeFileSync(path.join(assets.demos, 'example/index.html'), '<main>demo</main>');
  fs.writeFileSync(path.join(root, 'secret.html'), 'outside the demo root');
  fs.symlinkSync(path.join(root, 'secret.html'), path.join(assets.demos, 'escape.html'));
  const options = { assets, seed(home: string) { fs.writeFileSync(path.join(home, 'rust.json'), JSON.stringify({ front: 'rust', families: { files: 'rust' } })); } };
  let t: Target | undefined;
  try { t = await start(options); await run(t, assets, root); }
  finally { await t?.stop(); fs.rmSync(root, { recursive: true, force: true }); }
}

test('statics: SPA and assets keep CSP, media type, caching, HEAD, range and directory behavior', async () => {
  await fixture(async (t, assets) => {
    for (const route of ['/', '/index.html', '/issues/ACH-262', '/folder/']) {
      const response = await t.http('GET', route);
      assert.equal(response.status, 200, route);
      assert.equal(response.text, '<!doctype html><main>contract shell</main>');
      assert.equal(response.headers.get('content-security-policy'), "frame-ancestors 'self'");
    }
    for (const route of ['/', '/issues/ACH-262', '/folder/']) {
      assert.equal((await t.http('HEAD', route)).status, 404, `HEAD ${route}`);
    }
    const asset = await t.http('GET', '/app.js');
    assert.equal(asset.status, 200); assert.equal(asset.text, 'export const answer = 42;\n');
    assert.equal(asset.headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.equal(asset.headers.get('cache-control'), 'public, max-age=0');
    assert.equal(asset.headers.get('accept-ranges'), 'bytes');
    const meta = fs.statSync(path.join(assets.dist, 'app.js'));
    assert.equal(asset.headers.get('etag'), `W/"${meta.size.toString(16)}-${meta.mtime.getTime().toString(16)}"`);
    assert.equal(asset.headers.get('last-modified'), meta.mtime.toUTCString());
    const head = await t.http('HEAD', '/app.js');
    assert.equal(head.status, 200); assert.equal(head.text, '');
    assert.equal(head.headers.get('content-length'), String(Buffer.byteLength(asset.text)));
    assert.equal(head.headers.get('etag'), asset.headers.get('etag'));
    assert.equal(await conditional(t, '/app.js', { 'If-None-Match': asset.headers.get('etag')! }), 304);
    assert.equal(await conditional(t, '/app.js', { 'If-Modified-Since': asset.headers.get('last-modified')! }), 304);
    const range = await t.http('GET', '/app.js', undefined, { Range: 'bytes=0-2' });
    assert.equal(range.status, 206); assert.equal(range.text, 'exp');
    const linked = await t.http('GET', '/linked.js');
    assert.equal(linked.text, 'linked asset'); assert.equal(linked.headers.get('content-type'), 'text/javascript; charset=utf-8');
    const redirect = await fetch(t.base + '/folder', { redirect: 'manual', headers: { 'x-podcode-user': t.key } });
    assert.equal(redirect.status, 301); assert.equal(redirect.headers.get('location'), '/folder/'); await redirect.body?.cancel();
  });
});

test('statics: demos are sandboxed and read-only, reject escapes, and service workers use source then built fallback', async () => {
  await fixture(async (t, assets) => {
    const demo = await t.http('GET', '/demos/example/');
    assert.equal(demo.status, 200); assert.equal(demo.text, '<main>demo</main>');
    assert.equal(demo.headers.get('content-security-policy'), "sandbox allow-scripts allow-popups; frame-ancestors 'self'");
    assert.equal(demo.headers.get('cache-control'), 'no-store');
    assert.equal(demo.headers.get('access-control-allow-origin'), '*');
    assert.equal(demo.headers.get('x-content-type-options'), 'nosniff');
    for (const route of ['/demos/escape.html', '/demos/%2e%2e%2fsecret.html', '/demos/.private']) {
      const response = await t.http('GET', route);
      assert.equal(response.status, 403, route); assert.equal(response.text, 'Only files inside docs/demos are served.');
    }
    assert.equal((await t.http('GET', '/demos/missing.html')).status, 404);
    const write = await t.http('POST', '/demos/example/', {});
    assert.equal(write.status, 405); assert.equal(write.headers.get('allow'), 'GET, HEAD');
    const worker = await t.http('GET', '/browser-auth-sw.js');
    assert.equal(worker.status, 200); assert.equal(worker.text, '// source worker\n');
    assert.equal(worker.headers.get('cache-control'), 'no-cache');
    fs.unlinkSync(path.join(assets.public, 'browser-auth-sw.js'));
    assert.equal((await t.http('GET', '/browser-auth-sw.js/')).text, '// built worker\n');
  });
});

test('statics: every socket reads the build stamp from the dist currently being served', async () => {
  await fixture(async (t, assets) => {
    for (const commit of ['first', 'second']) {
      const stamp = { version: '1.2.3', commit, date: '2026-12-05T00:00:00.000Z' };
      fs.writeFileSync(path.join(assets.dist, 'build.json'), JSON.stringify(stamp));
      const events = await t.ws();
      try { assert.deepEqual(await events.next(e => e.type === 'build'), { type: 'build', id: `1.2.3+${commit}@${stamp.date}` }); }
      finally { await events.close(); }
    }
  });
});

// ACH-456: these requests formerly escaped to TypeScript. The roots are disposable and no page opens.
test('statics: anonymous reads, encoded paths, errors and range variants retain the TS response', async () => {
  await fixture(async (t, assets) => {
    const request = (method: string, route: string, headers: Record<string,string> = {}) => new Promise<{status:number; headers:http.IncomingHttpHeaders; text:string}>((resolve,reject) => {
      const req=http.request(t.base+route,{method,headers},res=>{
        const chunks:Buffer[]=[];res.on('data',c=>chunks.push(c));res.on('end',()=>resolve({status:res.statusCode!,headers:res.headers,text:Buffer.concat(chunks).toString()}));
      });req.on('error',reject);req.end();
    });
    assert.equal((await request('GET','/')).text,'<!doctype html><main>contract shell</main>');
    assert.equal((await request('GET','/demos/%00')).text,'Only files inside docs/demos are served.');
    assert.equal((await request('GET','/demos/%00')).status,403);
    assert.equal((await request('GET','/demos/%ZZ')).status,400);
    assert.equal((await request('GET','/DEMOS/example/')).text,'<!doctype html><main>contract shell</main>');
    assert.equal((await request('POST','/demos/example/')).status,405);
    assert.equal((await request('HEAD','/demos/missing.html')).text,'');
    for (const route of ['/demos/example/', '/browser-auth-sw.js']) {
      const original=await request('GET',route);
      for (const [headers,status,message] of [[{'If-Match':'"wrong"'},412,'Precondition Failed'],[{Range:'bytes=999999-'},416,'Range Not Satisfiable']] as const) {
        const failed=await request('GET',route,headers);
        assert.equal(failed.status,status);assert.equal(failed.text,JSON.stringify({error:message}));
        assert.equal(failed.headers.etag,original.headers.etag);assert.equal(failed.headers['cache-control'],original.headers['cache-control']);
        assert.equal(failed.headers['content-type'],original.headers['content-type']);
        assert.equal((await request('HEAD',route,headers)).text,'');
      }
    }
    const full=await request('GET','/app.js');
    for (const [range, expected] of [['bytes=0-1,2-3','expo'],['bytes=-2',';\n'],['bytes=7-','const answer = 42;\n']] as const) {
      const res=await request('GET','/app.js',{Range:range});assert.equal(res.status,206);assert.equal(res.text,expected);
    }
    for (const range of ['bytes=invalid','bytes=a-b','bytes=0-0,3-3']) assert.equal((await request('GET','/app.js',{Range:range})).text,full.text);
    assert.equal((await request('GET','/app.js',{Range:'bytes=0-2','If-Range':'"wrong"'})).status,200);
    assert.equal((await request('GET','/app.js',{'If-None-Match':full.headers.etag!})).status,304);
    const head=await request('HEAD','/app.js',{Range:'bytes=0-2'});assert.equal(head.status,206);assert.equal(head.headers['content-length'],'3');assert.equal(head.text,'');
    const redirect=await request('GET','/folder?x=1');
    assert.equal(redirect.status,301);assert.equal(redirect.headers.location,'/folder/?x=1');assert.equal(redirect.headers['content-type'],'text/html; charset=UTF-8');
    for (const [ext,type] of [['svg','image/svg+xml'],['map','application/json; charset=utf-8'],['ttf','font/ttf'],['zip','application/zip']] as const) {
      fs.writeFileSync(path.join(assets.dist,`asset.${ext}`),'fixture');assert.equal((await request('GET',`/asset.${ext}`)).headers['content-type'],type);
    }
  });
});
