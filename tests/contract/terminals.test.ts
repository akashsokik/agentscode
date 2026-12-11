// Ported from tests/terminals.test.ts (ACH-256): terminals over HTTP and their sockets, against any
// PODCODE_CONTRACT_TARGET. Each test runs a real shell in a project folder of the run. Not ported:
// "a new shell does not inherit the terminal PodCode was started from", a unit test of shellEnv.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';
import type { Project, TerminalInfo } from '../../shared/types.ts';
import { start, type Target } from './target.ts';

// A plain shell keeps the tests quick and independent of the user's own rc files; a child server inherits it.
process.env.SHELL = '/bin/sh';

async function boot() {
  const t = await start();
  const call = async (method: string, url: string, body?: unknown) => {
    const response = await t.http(method, url, body);
    return { status: response.status, data: response.status === 204 ? null : response.json };
  };
  const addProject = async (name: string) => {
    const folder = t.dir(name);
    const { data } = await call('POST', '/api/projects', { path: folder });
    return { project: data as Project, folder };
  };
  return { t, ws: t.base.replace(/^http/, 'ws'), call, addProject, close: () => t.stop() };
}

/** A terminal socket that gathers everything the shell prints. */
async function attach(t: Target, id: string) {
  const ws = new WebSocket(`${t.base.replace(/^http/, 'ws')}/ws/terminal/${id}`, { headers: { Origin: t.base, 'x-podcode-user': t.key } });
  let output = '';
  const controls: unknown[] = [];
  const waiters: (() => void)[] = [];
  ws.on('message', (data, isBinary) => {
    if (isBinary) output += Buffer.from(data as Buffer).toString('utf8');
    else controls.push(JSON.parse(String(data)));
    for (const wake of waiters.splice(0)) wake();
  });
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  return {
    ws,
    controls,
    get output() { return output; },
    type: (text: string) => ws.send(Buffer.from(text, 'utf8'), { binary: true }),
    /** Resolves once the output matches, or fails after a few seconds. */
    waitFor: (pattern: RegExp) => new Promise<RegExpMatchArray>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${pattern}. Output so far:\n${output}`)), 8000);
      const check = () => {
        const match = output.match(pattern);
        if (match) { clearTimeout(timer); resolve(match); } else waiters.push(check);
      };
      check();
    }),
  };
}

test('a terminal starts a shell in its project folder, and replays its output to a page that attaches later', async () => {
  const app = await boot();
  try {
    const { project, folder } = await app.addProject('alpha');
    const created = await app.call('POST', '/api/terminals', { projectId: project.id, cols: 90, rows: 20 });
    assert.equal(created.status, 201);
    const info = created.data as TerminalInfo;
    assert.equal(info.projectId, project.id);
    assert.equal(info.cwd, folder);
    assert.equal(info.shell, 'sh');
    assert.deepEqual((await app.call('GET', '/api/terminals')).data, [info]);

    const first = await attach(app.t, info.id);
    first.type('echo "cwd=$(pwd -P)"\r');
    const [, cwd] = await first.waitFor(/cwd=(\/[^\r\n]*)\r?\n/);
    assert.equal(cwd, fs.realpathSync(folder));

    first.ws.send(JSON.stringify({ type: 'resize', cols: 101, rows: 33 }));
    first.type('echo "size=$(stty size)"\r');
    await first.waitFor(/size=33 101/);
    first.ws.close();

    // A reloaded page attaches to the same shell and sees what it printed before.
    const second = await attach(app.t, info.id);
    await second.waitFor(/cwd=\//);
    second.type('echo "still=$((40 + 2))"\r');
    await second.waitFor(/still=42/);
    second.ws.close();
  } finally {
    await app.close();
  }
});

test('a shell that exits says so on its socket and leaves the list', async () => {
  const app = await boot();
  try {
    const { project } = await app.addProject('beta');
    const info = (await app.call('POST', '/api/terminals', { projectId: project.id })).data as TerminalInfo;
    const term = await attach(app.t, info.id);
    const closed = new Promise<number>(resolve => term.ws.once('close', code => resolve(code)));
    term.type('exit 3\r');
    assert.equal(await closed, 1000);
    assert.deepEqual(term.controls, [{ type: 'exit', exitCode: 3 }]);
    assert.deepEqual((await app.call('GET', '/api/terminals')).data, []);
  } finally {
    await app.close();
  }
});

test('closing a terminal or removing its project ends the shell', async () => {
  const app = await boot();
  try {
    const { project } = await app.addProject('gamma');
    const one = (await app.call('POST', '/api/terminals', { projectId: project.id })).data as TerminalInfo;
    const two = (await app.call('POST', '/api/terminals', { projectId: project.id })).data as TerminalInfo;
    const term = await attach(app.t, one.id);
    const closed = new Promise<void>(resolve => term.ws.once('close', () => resolve()));

    assert.equal((await app.call('DELETE', `/api/terminals/${one.id}`)).status, 204);
    await closed;
    assert.deepEqual(((await app.call('GET', '/api/terminals')).data as TerminalInfo[]).map(t => t.id), [two.id]);
    assert.equal((await app.call('DELETE', `/api/terminals/${one.id}`)).status, 404);

    assert.equal((await app.call('DELETE', `/api/projects/${project.id}`)).status, 204);
    assert.deepEqual((await app.call('GET', '/api/terminals')).data, []);
  } finally {
    await app.close();
  }
});

test('terminals refuse unknown projects, missing folders and foreign pages', async () => {
  const app = await boot();
  try {
    assert.equal((await app.call('POST', '/api/terminals', { projectId: 'nope' })).status, 404);

    const { project, folder } = await app.addProject('delta');
    fs.rmSync(folder, { recursive: true });
    const missing = await app.call('POST', '/api/terminals', { projectId: project.id });
    assert.equal(missing.status, 409);
    assert.match((missing.data as { error: string }).error, /folder is missing/);
    fs.mkdirSync(folder);

    const info = (await app.call('POST', '/api/terminals', { projectId: project.id })).data as TerminalInfo;
    const refused = async (url: string, headers: Record<string, string>) => {
      const ws = new WebSocket(url, { headers });
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => reject(new Error(`${url} opened for ${JSON.stringify(headers)}`)));
        ws.once('error', () => resolve());
      });
    };
    await refused(`${app.ws}/ws/terminal/${info.id}`, { Origin: 'https://evil.example', 'x-podcode-user': app.t.key });
    await refused(`${app.ws}/ws/terminal/${info.id}`, { Host: 'evil.example', Origin: app.t.base, 'x-podcode-user': app.t.key });

    // An unknown id opens, then closes with 4404, so the page can tell it apart from a dropped line.
    const ws = new WebSocket(`${app.ws}/ws/terminal/term_000000000000`, { headers: { Origin: app.t.base, 'x-podcode-user': app.t.key } });
    const code = await new Promise<number>(resolve => ws.once('close', c => resolve(c)));
    assert.equal(code, 4404);
  } finally {
    await app.close();
  }
});

test('the event feed lists terminals on connect and when they change', async () => {
  const app = await boot();
  try {
    const { project } = await app.addProject('epsilon');
    const ws = new WebSocket(`${app.ws}/ws`, { headers: { Origin: app.t.base, 'x-podcode-user': app.t.key } });
    const events: { type: string; terminals?: TerminalInfo[] }[] = [];
    const waiters: (() => void)[] = [];
    ws.on('message', data => {
      events.push(JSON.parse(String(data)));
      for (const wake of waiters.splice(0)) wake();
    });
    const nextTerminals = (count: number) => new Promise<TerminalInfo[]>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('No terminals event.')), 3000);
      const check = () => {
        const found = events.filter(e => e.type === 'terminals');
        if (found.length >= count) { clearTimeout(timer); resolve(found[count - 1].terminals!); } else waiters.push(check);
      };
      check();
    });
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    assert.deepEqual(await nextTerminals(1), []);
    const info = (await app.call('POST', '/api/terminals', { projectId: project.id })).data as TerminalInfo;
    assert.deepEqual(await nextTerminals(2), [info]);
    // A window that opens (or reloads) while the shell runs is told about it on connect.
    const late = new WebSocket(`${app.ws}/ws`, { headers: { Origin: app.t.base, 'x-podcode-user': app.t.key } });
    const lateTerminals = new Promise<TerminalInfo[]>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('No terminals event on the late socket.')), 3000);
      late.on('message', data => {
        const event = JSON.parse(String(data)) as { type: string; terminals?: TerminalInfo[] };
        if (event.type === 'terminals') { clearTimeout(timer); resolve(event.terminals!); }
      });
    });
    assert.deepEqual(await lateTerminals, [info]);
    late.close();
    await app.call('DELETE', `/api/terminals/${info.id}`);
    assert.deepEqual(await nextTerminals(3), []);
    ws.close();
  } finally {
    await app.close();
  }
});

test('a split starts in the folder its source shell reported, and only within the same project', async () => {
  const app = await boot();
  try {
    const { project, folder } = await app.addProject('zeta');
    const other = await app.addProject('eta');
    const source = (await app.call('POST', '/api/terminals', { projectId: project.id })).data as TerminalInfo;
    const term = await attach(app.t, source.id);
    // Markers are typed split in two, so the echo of the typed line cannot match them.
    // What zsh does after each command: OSC 7 with the folder, URL-encoded, ended by ESC and a backslash.
    term.type(`mkdir -p "sub dir" && cd "sub dir" && printf '\\033]7;file://host%s\\033\\\\' "$(pwd | sed 's/ /%20/g')" && echo "rep""orted"\r`);
    await term.waitFor(/reported\r?\n/);

    const split = (await app.call('POST', '/api/terminals', { projectId: project.id, from: source.id })).data as TerminalInfo;
    assert.equal(split.cwd, path.join(folder, 'sub dir'));
    const splitTerm = await attach(app.t, split.id);
    splitTerm.type('echo "cwd=$(pwd -P)"\r');
    const [, cwd] = await splitTerm.waitFor(/cwd=(\/[^\r\n]*)\r?\n/);
    assert.equal(cwd, fs.realpathSync(path.join(folder, 'sub dir')));

    // BEL ends it too; a terminal from another project, or no source, starts at the project's root.
    term.type(`cd .. && printf '\\033]7;file://host%s\\007' "$PWD" && echo "ba""ck"\r`);
    await term.waitFor(/back\r?\n/);
    assert.equal(((await app.call('POST', '/api/terminals', { projectId: project.id, from: source.id })).data as TerminalInfo).cwd, folder);
    assert.equal(((await app.call('POST', '/api/terminals', { projectId: other.project.id, from: source.id })).data as TerminalInfo).cwd, other.folder);
    term.ws.close();
    splitTerm.ws.close();
  } finally {
    await app.close();
  }
});

test('the busy check names the program running in a terminal, and leaves idle shells out', async () => {
  const app = await boot();
  try {
    const { project } = await app.addProject('theta');
    const idle = (await app.call('POST', '/api/terminals', { projectId: project.id })).data as TerminalInfo;
    const working = (await app.call('POST', '/api/terminals', { projectId: project.id })).data as TerminalInfo;
    const term = await attach(app.t, working.id);
    term.type('echo started; sleep 30\r');
    await term.waitFor(/started\r?\n/);
    const ids = `${idle.id},${working.id},term_gone`;
    let busy: Record<string, string> = {};
    for (let i = 0; i < 40 && !busy[working.id]; i++) {
      busy = (await app.call('GET', `/api/terminals/busy?ids=${ids}`)).data as Record<string, string>;
      if (!busy[working.id]) await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.deepEqual(busy, { [working.id]: 'sleep' });
    term.ws.close();
  } finally {
    await app.close();
  }
});

// ACH-455: under core=rust the core issues a terminal's ticket and checks its socket itself. This pins
// what the TypeScript server does with a browser page's terminal (PODCODE_CONTRACT_TARGET=ts is the oracle).
test('a browser page opens its terminal with a one-time ticket for that terminal only', async () => {
  const app = await boot();
  try {
    const { project } = await app.addProject('ticketed');
    const info = (await app.call('POST', '/api/terminals', { projectId: project.id, cols: 80, rows: 24 })).data as TerminalInfo;
    const route = `/ws/terminal/${info.id}`;
    const ticket = async (path: string) => {
      const answer = await app.t.http('POST', '/api/auth/socket-ticket', { path }, { Origin: app.t.base });
      assert.equal(answer.status, 200, answer.text);
      assert.equal(answer.headers.get('cache-control'), 'no-store');
      assert.match(answer.json.ticket, /^[0-9a-f]{64}$/);
      return answer.json.ticket as string;
    };
    /** A socket as web/browserAuth.ts opens one: no key, the ticket as its subprotocol. */
    const open = (given: string, path = route) => new Promise<{ outcome: string; ws?: WebSocket; output: () => string; closed: Promise<[number, string]> }>(resolve => {
      const ws = new WebSocket(`${app.ws}${path}`, [`podcode-ticket.${given}`], { headers: { Origin: app.t.base } });
      let output = '';
      ws.on('message', (data, binary) => { if (binary) output += Buffer.from(data as Buffer).toString('utf8'); });
      const closed = new Promise<[number, string]>(done => ws.once('close', (code, reason) => done([code, String(reason)])));
      ws.once('open', () => resolve({ outcome: `open ${ws.protocol}`, ws, output: () => output, closed }));
      ws.once('error', () => resolve({ outcome: 'refused', output: () => output, closed }));
    });
    const until = async (what: string, check: () => boolean) => {
      const end = Date.now() + 8000;
      while (!check()) {
        if (Date.now() > end) throw new Error(`Timed out waiting for ${what}.`);
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    };

    const first = await ticket(route);
    const page = await open(first);
    assert.equal(page.outcome, `open podcode-ticket.${first}`, 'the ticket is the protocol the server picks');
    page.ws!.send(Buffer.from('echo "ticketed=$((40 + 2))"\r', 'utf8'), { binary: true });
    await until('the shell\'s answer', () => /ticketed=42/.test(page.output()));
    page.ws!.send(JSON.stringify({ type: 'resize', cols: 97, rows: 31 }));
    page.ws!.send(Buffer.from('echo "size=$(stty size)"\r', 'utf8'), { binary: true });
    await until('the new size', () => /size=31 97/.test(page.output()));
    page.ws!.close();
    await page.closed;

    assert.equal((await open(first)).outcome, 'refused', 'once only');
    assert.equal((await open(await ticket('/ws'))).outcome, 'refused', '/ws\'s ticket opens no terminal');
    const other = `/ws/terminal/term_${'1'.repeat(12)}`;
    assert.equal((await open(await ticket(other))).outcome, 'refused', 'another terminal\'s ticket opens none');

    // An unknown terminal, with a ticket of its own: it opens, then closes with 4404 and why.
    const unknown = await open(await ticket(other), other);
    assert.match(unknown.outcome, /^open podcode-ticket\./);
    assert.deepEqual(await unknown.closed, [4404, 'No such terminal.']);
  } finally {
    await app.close();
  }
});
