#!/usr/bin/env node
// The TypeScript oracle for the leads line and the SuperAgent's autonomy text in the instructions
// (ACH-416): shared/roles.ts agentLeadsText and superLeadsText, and shared/autonomy.ts
// autonomyInstructions and cleanAutonomy, over fixed inputs. src/prompts/leads_tests.rs replays it
// byte for byte.
//
//   node rust/podcode-core/testdata/leads/oracle.mjs           rewrites cases.json
//   node rust/podcode-core/testdata/leads/oracle.mjs --check   fails if it is stale (npm test)
import fs from 'node:fs';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, '../../../..');
const { agentLeadsText, superLeadsText } = await import(`${root}/shared/roles.ts`);
const { autonomyInstructions, cleanAutonomy } = await import(`${root}/shared/autonomy.ts`);

const agentCases = [
  [[], []],
  [['web'], []],
  [['web', 'api'], []],
  [['web', 'api', 'docs'], [{ project: 'site', lead: 'Lux' }]],
  [[], [{ project: 'web', lead: 'Dee' }, { project: 'api', lead: 'Hal' }]],
];
const superCases = [
  [],
  [{ project: 'web', lead: 'Dee' }],
  [{ project: 'web', lead: 'Dee', stopped: true }, { project: 'api', lead: 'Hal', stopped: false }],
];
const levels = ['ask', 'standard', 'full'];
const askFirsts = [
  { deleteData: true, outsideAccounts: true, removeUserAgents: true, forcePush: true },
  { deleteData: false, outsideAccounts: false, removeUserAgents: false, forcePush: false },
  { deleteData: true, outsideAccounts: false, removeUserAgents: true, forcePush: false },
];
const autonomy = [];
for (const level of levels) for (const askFirst of askFirsts) for (const paused of [false, true]) {
  autonomy.push({ level, askFirst, paused, text: autonomyInstructions(level, askFirst, paused) });
}
const cleaned = [
  {}, { superAutonomy: 'standard' }, { superAutonomy: 'bogus', superAskFirst: { deleteData: false, forcePush: 'yes' } },
  { superAutonomy: 'ask', superAskFirst: null }, { superAskFirst: { outsideAccounts: false, removeUserAgents: false } },
].map(raw => ({ raw, clean: cleanAutonomy(raw) }));

const out = {
  agent: agentCases.map(([leading, others]) => ({ leading, others, text: agentLeadsText(leading, others) })),
  super: superCases.map(led => ({ led, text: superLeadsText(led) })),
  autonomy,
  cleaned,
};
const file = path.join(here, 'cases.json');
const text = `${JSON.stringify(out, null, 2)}\n`;
const summary = `${out.agent.length} agent, ${out.super.length} super, ${autonomy.length} autonomy, ${cleaned.length} cleaned`;
if (process.argv.includes('--check')) {
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) {
    console.error('stale: rust/podcode-core/testdata/leads/cases.json. The leads or autonomy texts changed: run this script without --check, then cargo test -p podcode-core leads.');
    process.exit(1);
  }
  console.log(`${summary} match cases.json`);
} else {
  fs.writeFileSync(file, text);
  console.log(`wrote ${summary}`);
}
process.exit(0);
