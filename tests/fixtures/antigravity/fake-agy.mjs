#!/usr/bin/env node
// A fake `agy acp` for tests (ACH-144). It speaks ACP (JSON-RPC over stdio) and replays any ndjson
// file of `> ` (client to agy) and `< ` (agy to client) lines, such as the recordings in this folder
// or a hand-written synthetic one. Never the real agy: no login, no network, no model.
//
// For each request PodCode sends, the fake answers with the fixture's next answer to that method
// (its result or its error). A request the fixture has but never answered is never answered here
// either (a hang). A method the fixture lacks gets an empty result. For session/prompt it replays
// the notifications and permission requests agy sent before its answer; a permission request waits
// for PodCode's answer. Where the recording shows PodCode sending session/cancel, the replay waits
// for a cancel, as it does for a prompt the fixture never answered. A cancel always ends the prompt
// as `cancelled`, as agy does.
//
//   FAKE_AGY_FIXTURE  the ndjson file (required)
//   FAKE_AGY_PROMPT   how many recorded prompts to skip (each turn is a new process; 0 by default)
//   FAKE_AGY_LOG      a file to log argv, the env names, and every message PodCode sent
//   FAKE_AGY_STEP_MS  wait this long before each replayed step (a slow, steady turn)
//   FAKE_AGY_IGNORE_CANCEL  set: session/cancel is logged but does nothing (a stalled agy), so only a kill ends it
import fs from 'node:fs';
import readline from 'node:readline';

const env = process.env;
const log = entry => { if (env.FAKE_AGY_LOG) fs.appendFileSync(env.FAKE_AGY_LOG, `${JSON.stringify(entry)}\n`); };
log({ argv: process.argv.slice(2), env: Object.keys(env).filter(k => /TOKEN|PODCODE/i.test(k)) });

// The fixture as exchanges: each client request with agy's answer, and for a prompt what came between.
const lines = fs.readFileSync(env.FAKE_AGY_FIXTURE, 'utf8').split('\n').filter(l => l.startsWith('> ') || l.startsWith('< '));
const exchanges = [];
const open = new Map();
for (const line of lines) {
  const message = JSON.parse(line.slice(2));
  if (line.startsWith('> ')) {
    if (message.method && message.id !== undefined) {
      const exchange = { method: message.method, answer: null, steps: [], holdAt: null };
      exchanges.push(exchange);
      open.set(message.id, exchange);
    } else if (message.method === 'session/cancel') {
      for (const exchange of open.values()) if (exchange.method === 'session/prompt' && exchange.holdAt === null) exchange.holdAt = exchange.steps.length;
    }
    continue;
  }
  if (!message.method && open.has(message.id)) {
    open.get(message.id).answer = message;
    open.delete(message.id);
    continue;
  }
  for (const exchange of open.values()) if (exchange.method === 'session/prompt') exchange.steps.push(message);
}
const queues = new Map();
for (const exchange of exchanges) queues.set(exchange.method, [...(queues.get(exchange.method) ?? []), exchange]);
queues.set('session/prompt', (queues.get('session/prompt') ?? []).slice(Number(env.FAKE_AGY_PROMPT ?? 0)));
const take = method => {
  const queue = queues.get(method);
  if (!queue) return undefined;
  return queue.length > 1 ? queue.shift() : queue[0];
};

const write = message => process.stdout.write(`${JSON.stringify(message)}\n`);
let nextId = 9000;
const waiting = new Map();
let cancel = null;

function reply(id, exchange) {
  if (!exchange.answer) return; // never answered: a hang
  const { result, error } = exchange.answer;
  write(error ? { jsonrpc: '2.0', id, error } : { jsonrpc: '2.0', id, result });
}

async function prompt(id, exchange) {
  const cancelled = new Promise(resolve => { cancel = resolve; });
  const usage = exchange?.answer?.result?.usage;
  const stop = () => write({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled', ...(usage ? { usage } : {}) } });
  if (!exchange) return void write({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  for (const [index, step] of exchange.steps.entries()) {
    if (env.FAKE_AGY_STEP_MS) await new Promise(resolve => setTimeout(resolve, Number(env.FAKE_AGY_STEP_MS)));
    if (exchange.holdAt === index) return void cancelled.then(stop);
    if (step.method === 'session/request_permission') {
      const askId = nextId++;
      const answered = new Promise(resolve => waiting.set(askId, resolve));
      write({ ...step, id: askId });
      const answer = await Promise.race([answered, cancelled.then(() => null)]);
      if (answer === null) return void stop();
      continue;
    }
    write(step);
  }
  if (!exchange.answer || exchange.holdAt === exchange.steps.length) return void cancelled.then(stop);
  reply(id, exchange);
}

readline.createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  log(message);
  if (message.id !== undefined && !message.method) {
    waiting.get(message.id)?.(message.result);
    waiting.delete(message.id);
    return;
  }
  const { id, method } = message;
  if (method === 'session/cancel') return void (env.FAKE_AGY_IGNORE_CANCEL ? undefined : cancel?.());
  if (id === undefined) return;
  const exchange = take(method);
  if (method === 'session/prompt') return void prompt(id, exchange);
  if (exchange) return reply(id, exchange);
  write({ jsonrpc: '2.0', id, result: method === 'initialize' ? { protocolVersion: 1 } : {} });
});
