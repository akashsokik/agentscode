// ACH-329 (R12b): what TypeScript says, for rust/podcode-core/src/remote_routes.rs to match.
// Run from anywhere: `node rust/podcode-core/fixtures/remote-routes/oracle.mjs` writes the JSON files
// beside it; `--check` writes nothing and exits 1 when one is stale (tests/remoteRoutesOracle.test.ts).
// Every answer comes from TypeScript's own code: the route lists and filters (server/remoteRoutes.ts),
// a real Express router set up as app.ts sets it (case-sensitive, strict routing off), the socket
// patterns read out of server/remoteServer.ts, the folder rules on a scratch home, and the bind checks.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, '../../../..');
const at = file => new URL(`file://${path.join(root, file)}`).href;
const routes = await import(at('server/remoteRoutes.ts'));
const folders = await import(at('server/remoteFolders.ts'));
const address = await import(at('server/remoteAddress.ts'));
const { REMOTE_FOLDERS_MAX } = await import(at('shared/remote.ts'));

const out = {};

// ---- the lists ------------------------------------------------------------------------------
out['lists.json'] = {
  remote: routes.REMOTE_ROUTES,
  remoteOwn: routes.REMOTE_OWN_ROUTES,
  localOnly: Object.entries(routes.LOCAL_ONLY_ROUTES),
  remoteSockets: routes.REMOTE_SOCKETS,
  localOnlySockets: routes.LOCAL_ONLY_SOCKETS,
  remoteEvents: [...routes.REMOTE_EVENTS],
};

// ---- every route of the app, classified by its key ----------------------------------------
const classOf = key => routes.isRemoteRoute(...key.split(' ')) ? 'remote'
  : routes.REMOTE_OWN_ROUTES.includes(key) ? 'remote-own'
  : Object.hasOwn(routes.LOCAL_ONLY_ROUTES, key) ? 'local-only'
  : 'neither';
const contract = JSON.parse(fs.readFileSync(path.join(root, 'tests/contract/routes.json'), 'utf8'));
out['classify.json'] = contract.routes.map(r => ({ method: r.method, path: r.path, class: classOf(routes.routeKey(r.method, r.path)) }));

// ---- concrete requests through Express, as app.ts routes them ----------------------------
const appSource = fs.readFileSync(path.join(root, 'server/app.ts'), 'utf8');
if (!/app\.set\('case sensitive routing', true\);/.test(appSource)) throw new Error('app.ts no longer sets case sensitive routing: update the oracle and remote_routes.rs');
const ordered = [
  ...routes.REMOTE_ROUTES.map(key => [key, 'remote']),
  ...routes.REMOTE_OWN_ROUTES.map(key => [key, 'remote-own']),
  ...Object.keys(routes.LOCAL_ONLY_ROUTES).map(key => [key, 'local-only']),
];
function router(entries) {
  const r = express.Router({ caseSensitive: true, strict: false });
  for (const [key] of entries) {
    const [method, route] = key.split(' ');
    r[method.toLowerCase()](route, (req, res) => { res.hit = { key, params: { ...req.params } }; });
  }
  return r;
}
async function through(r, method, url) {
  const res = { hit: null, setHeader() {}, getHeader() {}, end() {} };
  return new Promise(resolve => {
    r.handle({ method, url, headers: {} }, res, err => resolve(err ? { error: err.status ?? 500 } : null));
    setImmediate(() => resolve(res.hit));
  });
}
const all = router(ordered);
const byClass = Object.fromEntries(['remote', 'remote-own', 'local-only'].map(c => [c, router(ordered.filter(([, k]) => k === c))]));
const probes = new Map();
const add = (method, url) => probes.set(`${method} ${url}`, [method, url]);
for (const [key] of ordered) {
  const [method, route] = key.split(' ');
  const fill = value => route.replace(/:[A-Za-z]+/g, value);
  const concrete = fill('p-1');
  add(method, concrete);
  add(method, `${concrete}/`);
  add(method, `${concrete}//`);
  add(method, `${concrete}?q=1&bad=%zz`);
  add(method, concrete.toUpperCase());
  add(method, concrete.replace(/\/([a-z])([^/]*)$/, (_, c, rest) => `/${c.toUpperCase()}${rest}`));
  add(method.toLowerCase(), concrete);
  add(method === 'GET' ? 'HEAD' : 'PUT', concrete);
  if (route.includes(':')) for (const v of ['a%2Fb', '%E2%82%AC', 'UPPER', 'bad%zz', '%', '%C0%80', 'x.y', '']) add(method, fill(v));
}
for (const url of ['/', '/api', '/api/', '/ws', '/api/unknown', '/api/remote/pairing/', '/api/refs/search', '/api/refs/search/', 'api/state', '/api/state?', '/api//state']) add('GET', url);
out['match.json'] = [];
for (const [method, url] of probes.values()) {
  const result = await through(all, method, url);
  const classes = [];
  for (const [c, r] of Object.entries(byClass)) if (await through(r, method, url)) classes.push(c);
  if (classes.length > 1) throw new Error(`${method} ${url} is in more than one class: ${classes}`);
  out['match.json'].push({ method, url, result: result?.key ? { key: result.key, class: ordered.find(([k]) => k === result.key)[1], params: result.params } : result });
}

// ---- sockets, by the remote listener's own patterns -----------------------------------------
const serverSource = fs.readFileSync(path.join(root, 'server/remoteServer.ts'), 'utf8');
const pattern = name => {
  const m = new RegExp(`const ${name} = (\\/\\^.*?\\$\\/)\\.exec\\(pathname\\)`).exec(serverSource);
  if (!m) throw new Error(`remoteServer.ts: no ${name} pattern`);
  // The literal's text between its slashes (it has no flags), as a RegExp: nothing is evaluated.
  return new RegExp(m[1].slice(1, -1));
};
if (!serverSource.includes("if (pathname !== '/ws' && !terminalId && !browserTabId) return refuse(404);")) throw new Error('remoteServer.ts: the socket gate changed');
const terminal = pattern('terminalId');
const browser = pattern('browserTabId');
const socketPaths = ['/ws', '/ws/', '/WS', '/ws/terminal/term_1', '/ws/terminal/a-b_C9', `/ws/terminal/${'a'.repeat(64)}`, `/ws/terminal/${'a'.repeat(65)}`, '/ws/terminal/', '/ws/terminal/a/b', '/ws/terminal/a%2Fb', '/ws/terminal/a.b', '/ws/Terminal/x', '/ws/terminal/x/', '/ws/browser/tab_1', '/ws/browser/', `/ws/browser/${'b'.repeat(64)}`, `/ws/browser/${'b'.repeat(65)}`, '/browser-bridge', '/ws/terminal/é', '/api/state'];
out['sockets.json'] = socketPaths.map(p => {
  const t = terminal.exec(p)?.[1];
  const b = browser.exec(p)?.[1];
  return { path: p, result: p === '/ws' ? { kind: 'feed' } : t ? { kind: 'terminal', id: t } : b ? { kind: 'browser', id: b } : null };
});

// ---- events and views ---------------------------------------------------------------------------
const dream = { id: 'd1', agentId: 'a1', at: 5, reason: 'idle', status: 'applied', ops: [{ op: 'add' }], profile: [{ op: 'add', text: 'about the user' }], diary: 'line', metrics: { n: 1 } };
const peer = (device, agent) => `remote:${device}:${agent}`;
const message = (from, to) => ({ id: 'm', fromAgentId: from, toAgentId: to, text: 'hi' });
const conversation = by => ({ id: 'c', startedBy: by, title: 't' });
const eventCases = [];
const types = ['agent', 'agentRemoved', 'project', 'projectRemoved', 'entry', 'message', 'conversation', 'channel', 'channelRemoved', 'post', 'approval', 'approvalResolved', 'terminals', 'models', 'refs', 'memory', 'dream', 'soulProposal', 'browserTabs', 'super', 'settings', 'profile', 'build', 'snapshot', 'unknownFuture'];
for (const type of types) {
  const event = type === 'dream' ? { type, dream } : type === 'message' ? { type, message: message('a1', 'a2') } : type === 'conversation' ? { type, conversation: conversation('a1') } : { type, value: 1 };
  eventCases.push({ event, device: null });
}
for (const device of [null, 'dev1', 'dev2']) {
  for (const [from, to] of [['a1', peer('dev1', 'x')], [peer('dev2', 'y'), 'a1'], [peer('dev1', 'x'), peer('dev2', 'y')], ['remote:', 'a1'], ['remote:dev1:', 'a1'], ['remote::x', 'a1']]) eventCases.push({ event: { type: 'message', message: message(from, to) }, device });
  for (const by of ['a1', peer('dev1', 'x'), peer('dev2', 'y')]) eventCases.push({ event: { type: 'conversation', conversation: conversation(by) }, device });
}
const snapshot = {
  agents: [{ id: 'a1' }], profile: { text: 'user.md' }, super: { on: true }, projects: [],
  settings: { theme: 'dark', superAutonomy: 'full', superDailyBudgetUsd: 5, superior: 1, model: 'x' },
  messages: [message('a1', 'a2'), message('a1', peer('dev2', 'y'))], conversations: [conversation('a1'), conversation(peer('dev1', 'x'))],
  home: { at: 1 },
};
out['events.json'] = {
  events: eventCases.map(c => ({ ...c, result: routes.remoteEvent(c.event, c.device) })),
  dream: { input: dream, result: routes.remoteDream(dream) },
  dreams: { input: { agentId: 'a1', dreams: [dream, { ...dream, id: 'd2', profile: undefined }], more: true }, result: routes.remoteDreams({ agentId: 'a1', dreams: [dream, { ...dream, id: 'd2', profile: undefined }], more: true }) },
  snapshots: [null, 'dev1', 'dev2'].map(device => ({ device, input: snapshot, result: routes.remoteSnapshot(snapshot, device) })),
};

// ---- folders, on a scratch home ------------------------------------------------------------------
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-remote-folders-'));
try {
  const home = path.join(scratch, 'home');
  const mk = rel => fs.mkdirSync(path.join(home, rel), { recursive: true });
  for (const d of ['proj/sub', '.hidden/in', 'Library/Caches', 'data/inner', 'Zeta', 'alpha', 'Beta', '_under', '-dash', '123', 'beta2', 'x.y', 'MiXed']) mk(d);
  fs.mkdirSync(path.join(scratch, 'outside'));
  fs.writeFileSync(path.join(home, 'file.txt'), 'x');
  fs.writeFileSync(path.join(home, 'proj', 'readme'), 'x');
  fs.symlinkSync(path.join(scratch, 'outside'), path.join(home, 'link-out'));
  fs.symlinkSync(path.join(home, 'proj'), path.join(home, 'link-in'));
  fs.symlinkSync(path.join(home, '.hidden'), path.join(home, 'link-hidden'));
  fs.symlinkSync(path.join(home, 'data'), path.join(home, 'link-data'));
  fs.symlinkSync(path.join(home, 'file.txt'), path.join(home, 'link-file'));
  fs.symlinkSync(path.join(home, 'nowhere'), path.join(home, 'link-broken'));
  const rules = { home, dataDir: path.join(home, 'data') };
  const realHome = fs.realpathSync.native(home);
  const realScratch = fs.realpathSync.native(scratch);
  // Paths in answers, with the scratch folder's real path as <root> (so the files are the same on every run).
  const show = v => JSON.parse(JSON.stringify(v ?? null).replaceAll(realScratch, '<root>').replaceAll(scratch, '<root>'));
  const inputs = [
    { kind: 'missing' }, { kind: 'value', value: null }, { kind: 'value', value: 12 }, { kind: 'value', value: '' }, { kind: 'value', value: 'proj' },
    { kind: 'value', value: '<home>/a\u0000b' }, { kind: 'value', value: `<home>/${'x'.repeat(4100)}` }, { kind: 'value', value: `/${'é'.repeat(2047)}` },
    ...['', '/', '/proj', '/proj/', '/proj/sub', '/proj/readme', '/.hidden', '/.hidden/in', '/.hidden/missing', '/Library', '/LIBRARY', '/library/x', '/Library/Caches',
      '/data', '/data/inner', '/data/missing', '/missing', '/missing/deeper', '/file.txt', '/link-out', '/link-in', '/link-hidden', '/link-data', '/link-file', '/link-broken', '/proj/../proj', '/MiXed']
      .map(rel => ({ kind: 'value', value: `<home>${rel}` })),
    { kind: 'value', value: '<root>/outside' }, { kind: 'value', value: '<root>' }, { kind: 'value', value: '/nonexistent-podcode/x' },
  ];
  const real = input => input.kind === 'missing' ? undefined : typeof input.value === 'string' ? input.value.replace('<home>', home).replace('<root>', scratch) : input.value;
  out['folders.json'] = {
    tree: 'see oracle.mjs: home with proj/sub, .hidden/in, Library/Caches, data/inner, Zeta, alpha, Beta, _under, -dash, 123, beta2, x.y, MiXed, file.txt, proj/readme, and links link-out, link-in, link-hidden, link-data, link-file, link-broken; dataDir <home>/data',
    check: inputs.flatMap(input => [false, true].map(allowHome => ({ input, allowHome, result: show(folders.checkRemoteFolder(real(input), rules, allowHome)) }))),
    list: [...inputs.filter(i => i.kind === 'missing' || typeof i.value === 'string'), ...[]].map(input => ({ input, result: show(folders.listRemoteFolders(real(input), rules)) })),
    listMax: { max: 3, result: show(folders.listRemoteFolders(home, rules, 3)) },
    foldersMax: REMOTE_FOLDERS_MAX,
    realHome: show(realHome),
  };
  // The Intl.Collator order the picker sorts names in (sensitivity base), for every printable ASCII character.
  const ascii = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i));
  out['collation.json'] = { ascii: ascii.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }) || a.charCodeAt(0) - b.charCodeAt(0)).join(''), ties: ascii.filter((c, i) => i > 0 && c.localeCompare(ascii[i - 1], undefined, { sensitivity: 'base' }) === 0).join('') };
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}

// ---- bind addresses --------------------------------------------------------------------------------
const addressInputs = [
  null, 12, '', ' 100.64.0.1', '100.64.0.1 ', ' 100.64.0.1', '﻿100.64.0.1', '\u0085100.64.0.1', '100.64.0.1 ',
  '100.64.0.1', '100.127.255.255', '100.128.0.0', '100.63.255.255', '10.0.0.1', '10.255.255.255', '172.16.0.1', '172.31.255.255', '172.32.0.1', '172.15.0.1', '192.168.1.2', '192.169.0.1',
  '0.0.0.0', '127.0.0.1', '127.1.2.3', '8.8.8.8', '169.254.1.1', '010.0.0.1', '10.0.0.01', '10.0.0', '10.0.0.1.2', '256.0.0.1', '10.0.0.-1', '1e1.0.0.1', '١٠.0.0.1',
  '10.0.0.1:80', '[fd7a:115c:a1e0::1]:443', '[fd7a:115c:a1e0::1]', '[a\nb]:80', '[a\rb]:80', '[a]b]:80', '100.64.0.1:', 'fe80::1%en0', 'host.local', 'localhost',
  '::', '::0', '0:0:0:0:0:0:0:0', '::1', '0:0:0:0:0:0:0:1', '::ffff:10.0.0.1', '::ffff:a00:1', '::a00:1', '64:ff9b::10.0.0.1', '::10.0.0.1',
  'fd7a:115c:a1e0::1', 'FD7A:115C:A1E0::1', 'fd7a:115c:a1e0:0:0:0:0:1', 'fd7a:115c:a1e0:ab12:4843:cd96:6258:b240', 'fd7a:115c:a1e1::1', 'fd7a:115c:a1e0:0000::0001', 'fd7a:115c:a1e0::0:0:1', 'fd7a:115c:a1e0:0:1:2:3:4', 'fd7a:115c:a1e0:0:0:1:0:0', 'fd7a:115c:a1e0:1:0:0:2:3',
  'fe80::1', '2001:db8::1', 'fc00::1', 'fd7a:115c:a1e0:::1', 'fd7a:115c:a1e0::1::2', 'fd7a:115c:a1e0:00001::1', 'gd7a::1', ':fd7a:115c:a1e0::1', 'fd7a:115c:a1e0::1:', '1:2:3:4:5:6:7:8:9', '1:2:3:4:5:6:7::',
];
out['addresses.json'] = {
  check: addressInputs.map(input => ({ input, result: address.checkBindAddress(input) })),
  hostFor: [['100.64.0.1', 4320], ['fd7a:115c:a1e0::1', 80]].map(([a, p]) => ({ address: a, port: p, result: address.hostFor(a, p) })),
  candidates: (() => {
    const interfaces = {
      lo0: [{ address: '127.0.0.1', internal: true }, { address: '::1', internal: true }],
      en0: [{ address: '192.168.1.20', internal: false }, { address: 'fe80::1', internal: false }, { address: '2001:db8::5', internal: false }],
      utun4: [{ address: 'fd7a:115c:a1e0::9', internal: false }, { address: '100.100.1.2', internal: false }],
      en1: [{ address: '10.1.2.3', internal: false }, { address: '192.168.1.20', internal: false }, { address: '8.8.4.4', internal: false }],
    };
    return { interfaces: Object.entries(interfaces), result: address.candidateAddresses(interfaces) };
  })(),
};

// ---- write or check ---------------------------------------------------------------------------------
const check = process.argv.includes('--check');
const stale = [];
for (const [name, value] of Object.entries(out)) {
  const file = path.join(here, name);
  const text = `${JSON.stringify(value, null, 1)}\n`;
  if (check) { if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) stale.push(name); }
  else fs.writeFileSync(file, text);
}
if (stale.length) {
  console.error(`stale: ${stale.join(', ')}; run node rust/podcode-core/fixtures/remote-routes/oracle.mjs`);
  process.exit(1);
}
