import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { inQuietHours } from '../shared/superAgent.ts';
import type { Checkback, IssueEvent, IssueWatch, SuperIssue, WatchOn } from '../shared/types.ts';
import { applyWatchHits, checkbackDelay, consumedWakes, dueWakes, planWakes, wakePrompt, watchHits, withHit, type WakeAgent } from '../server/wakeups.ts';
import { APPLY_CASES, CHECKBACK_INPUTS, CONSUME_CASES, DUE_CASES, GATE_CASES, HELD_CASES, HIT_CASES, PLAN_CASES, PROMPT_CASES, QUIET_CASES, TICK_CASES, WITH_HIT_CASES } from './fixtures/wakeups/cases.ts';
import { runTick, type TickHost } from '../server/superTick.ts';
import { dailyHeld, podcodeHeld, updateBlocked, wakeHeld, watcherHeld, type GateSettings } from '../server/wakeGate.ts';

// ACH-273 (R11d): the golden table the Rust wake-ups core (rust/podcode-core/src/wakeups) is tested
// against: what the TypeScript functions return for each case in tests/fixtures/wakeups/cases.ts, with
// every JSON value written as JSON.stringify writes it, so key order and number forms count too. If
// wakeups.ts or inQuietHours change on purpose, regenerate it (PODCODE_WRITE_GOLDEN=1) and the Rust
// test shows what to port.

const GOLDEN = path.join(import.meta.dirname, 'fixtures', 'wakeups', 'wakeups-golden.json');

const outcome = (run: () => unknown) => {
  try {
    return { ok: run() };
  } catch (err) {
    return { error: (err as Error).message };
  }
};

function table() {
  return {
    checkbackDelay: CHECKBACK_INPUTS.map(value => ({ in: value === undefined ? null : value, ...outcome(() => checkbackDelay(value)) })),
    dueWakes: DUE_CASES.map(c => {
      const due = dueWakes(c.checkbacks as Checkback[], c.watches as unknown as IssueWatch[], c.now);
      return { ...c, out: { checkbacks: JSON.stringify(due.checkbacks), watches: JSON.stringify(due.watches) } };
    }),
    withHit: WITH_HIT_CASES.map(c => ({ ...c, out: JSON.stringify(withHit(c.watch as unknown as IssueWatch, c.line)) })),
    watchHits: HIT_CASES.map(c => {
      const issue = c.issues.find(i => i.id === c.issueId)!;
      return { ...c, out: watchHits(c.issues as unknown as SuperIssue[], issue as unknown as SuperIssue, c.event as unknown as IssueEvent, c.who) };
    }),
    wakePrompt: PROMPT_CASES.map(c => ({
      ...c,
      out: wakePrompt({ checkbacks: c.checkbacks as Checkback[], watches: c.watches as unknown as IssueWatch[] }, id => (c.keys as Record<string, string>)[id] ?? 'a removed issue', at => (c.times as Record<string, string>)[String(at)] ?? `t${at}`),
    })),
    consume: CONSUME_CASES.map(c => {
      const out = consumedWakes(c.checkbacks as Checkback[], c.watches as unknown as IssueWatch[], { checkbacks: c.dueCheckbacks as Checkback[], watches: c.dueWatches as unknown as IssueWatch[] }, c.now, id => c.open[id]);
      return { ...c, out: { checkbacks: out.checkbacks ? JSON.stringify(out.checkbacks) : null, watches: out.watches ? JSON.stringify(out.watches) : null } };
    }),
    planWakes: PLAN_CASES.map(c => {
      const issues = c.issues as Record<string, { key: string; open: boolean }>;
      const held = c.held as Record<string, string>;
      const times = c.times as Record<string, string>;
      const plan = planWakes(c.agents as unknown as WakeAgent[], c.now, c.max, {
        issue: id => issues[id],
        mayStart: (id, forUser, started) => held[id] !== 'all' && !(held[id] === 'podcode' && !forUser) && c.inFlight + started < c.cap,
        timeOf: at => times[String(at)] ?? `t${at}`,
      });
      return { ...c, out: { turns: plan.turns, notes: plan.notes, lists: plan.lists.map(l => JSON.stringify(l)), changed: plan.changed } };
    }),
    // Each check with the lazy counts it asked for, in order: the Rust gate must ask the same.
    gate: GATE_CASES.map(c => {
      const now = new Date(2026, 0, 1, c.hour, c.minute);
      const settings = c.settings as GateSettings;
      const run = (check: (asked: string[]) => string | null) => { const asked: string[] = []; return { out: check(asked), asked }; };
      const wakes = (asked: string[]) => () => (asked.push('wakes'), c.wakes);
      const spent = (asked: string[]) => () => (asked.push('spent'), c.spent);
      const idle = (asked: string[]) => () => (asked.push('idle'), c.idle);
      return {
        ...c,
        wakeHeld: run(asked => wakeHeld(settings, now, wakes(asked))),
        dailyHeld: run(asked => dailyHeld(settings, spent(asked))),
        watcherHeld: run(asked => watcherHeld(settings, now, wakes(asked), spent(asked))),
        updateBlocked: run(asked => updateBlocked(c.hasSuper, settings, now, wakes(asked), spent(asked), idle(asked))),
      };
    }),
    podcodeHeld: HELD_CASES.map(c => {
      const asked: string[] = [];
      const out = podcodeHeld({ ...c.agent, somethingQueued: () => (asked.push('queued'), c.agent.queued) }, c.userWork, c.settings as GateSettings, new Date(2026, 0, 1, c.hour, c.minute), () => (asked.push('daily'), c.daily));
      return { ...c, out, asked };
    }),
    // Every host call in order, so the Rust tick must make the same calls with the same arguments.
    runTick: TICK_CASES.map(c => {
      const log: string[] = [];
      const host: TickHost = {
        refreshIssueLinks: () => { log.push('refreshIssueLinks'); },
        expireClaims: () => { log.push('expireClaims'); },
        warnLapsing: () => { log.push('warnLapsing'); },
        deliverWakes: max => (log.push(`deliverWakes(${max})`), c.woke),
        promptIdleToClaim: max => { log.push(`promptIdleToClaim(${max})`); },
        superId: () => (log.push('superId'), c.superId),
        morning: () => { log.push('morning'); },
        dueRoutines: () => (log.push('dueRoutines'), c.routines),
        agents: () => (log.push('agents'), c.agents),
        approvals: () => (log.push('approvals'), c.approvals),
        note: event => { log.push(`note ${JSON.stringify(event)}`); },
        flush: () => (log.push('flush'), c.flush),
        drainMail: superId => { log.push(`drainMail(${superId})`); },
        publishSuper: () => { log.push('publishSuper'); },
        now: () => (log.push('now'), c.now),
      };
      const stuckNoted = new Set<string>();
      for (let i = 0; i < c.ticks; i++) { log.push(`-- tick ${i + 1}`); runTick(host, stuckNoted); }
      return { ...c, log };
    }),
    applyWatchHits: APPLY_CASES.map(c => {
      const out = applyWatchHits(c.agents as unknown as { id: string; watches?: IssueWatch[] }[], c.hits as { watchedId: string; on: WatchOn; line: string }[], id => c.own.includes(id));
      return { ...c, out: { changed: out.changed.map(x => JSON.stringify(x)), hit: out.hit } };
    }),
    quietHours: QUIET_CASES.map(([from, to, hour, minute]) => ({
      from: from ?? null, to: to ?? null, hour, minute,
      out: inQuietHours({ superQuietFrom: from as string, superQuietTo: to as string }, new Date(2026, 0, 1, hour, minute)),
    })),
  };
}

test('the wake-ups golden table matches what the TypeScript functions return', () => {
  const now = `${JSON.stringify(table(), null, 2)}\n`;
  if (process.env.PODCODE_WRITE_GOLDEN === '1') fs.writeFileSync(GOLDEN, now);
  assert.equal(fs.readFileSync(GOLDEN, 'utf8'), now, 'wakeups.ts or inQuietHours changed: regenerate the golden (PODCODE_WRITE_GOLDEN=1) and port the change to rust/podcode-core/src/wakeups');
});
