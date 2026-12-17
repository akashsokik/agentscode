// ACH-555: disposable native core and engine stand-ins for the p-s assertion ports.
import fs from 'node:fs';
import type { SuperState } from '../../../shared/types.ts';
import path from 'node:path';
import { startRust, replaceStandIn, shQuote } from '../../contract/target.ts';
import { STUB_BIN } from '../../contract/engine/hub.ts';
export async function superTeam() {
  let trace = '';
  const t = await startRust({ seed: (_home, run) => {
    trace = path.join(run, 'claude-protocol.log');
    replaceStandIn(run, 'claude', `#!/bin/sh\n. ${shQuote(path.join(run, 'bin', 'hub.env'))}\nexport PODCODE_FAKE_ENGINE_TRACE=${shQuote(trace)}\nexec ${shQuote(path.join(STUB_BIN, 'claude'))} "$@"\n`);
  } });
  try {
    await t.api.settings({ superQuietFrom: '00:00', superQuietTo: '00:00', superWake: false, superMorning: false });
    const web = await t.api.addProject({ path: t.dir('web') });
    const ada = await t.api.createAgent({ name: 'Ada', engine: 'claude', projectId: web.id });
    const sup = await t.api.createSuper();
    const start = async (id: string, text: string) => { await t.api.send(id, text); return t.engines.nextTurn({ text }); };
    const turn = await start(sup.id, 'Run the team.');
    const call = async (tool: string, args: Record<string, unknown>) => {
      const r = await t.api.comms(turn.token!, tool, args);
      if (r.status !== 200) throw Object.assign(new Error(r.json?.error ?? r.text), { status: r.status });
      return r.json?.podcodeMidTurnMail ? r.json.result : r.json;
    };
    const disk = async () => { await t.idle(); return JSON.parse(fs.readFileSync(path.join(t.home!, 'state.json'), 'utf8')); };
    const agent = async (id: string) => (await disk()).agents.find((a: any) => a.id === id);
    const channel = async (id: string) => (await disk()).channels.find((c: any) => c.id === id);
    const instructions = () => fs.readFileSync(trace, 'utf8').split('\n')
      .filter(line => line.startsWith(`> claude[${turn.process!.pid}] `))
      .map(line => JSON.parse(line.slice(line.indexOf('{'))))
      .find(message => message.type === 'control_request' && message.request?.subtype === 'initialize')?.request.appendSystemPrompt;
    return { t, web, ada, sup, turn, start, call, disk, agent, channel, instructions, view: (): Promise<SuperState> => t.api.superView() };
  } catch (error) { await t.stop(); throw error; }
}
export const refused = (code: number, message?: RegExp) => (error: unknown) => {
  const e = error as { status?: number; message?: string };
  return e.status === code && (!message || message.test(e.message ?? ''));
};
