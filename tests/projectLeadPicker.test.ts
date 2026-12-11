import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import type { Agent, Project } from '../shared/types.ts';
import { chooseLead, leadChoices, leadLine, leadTag, projectLead } from '../web/sidebar/projectLead.ts';

// ACH-140 (approved look ACH-D169, the model ALL-D18): the project's Lead row picks or clears its lead
// through PATCH /api/projects/:id/lead; the workspace column says who leads, and the lead's card says so.

const read = (path: string) => fs.readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const agent = (id: string, name: string, role: Agent['role'] = 'dev') => ({ id, name, role }) as Agent;
const web = (leadId?: string) => ({ id: 'p-web', name: 'web', ...(leadId ? { leadId } : {}) }) as Project;
const AGENTS = [agent('ada', 'Ada'), agent('gus', 'Gus'), agent('ivy', 'Ivy', 'reviewer')];

test('the line above the project\'s agents: who leads it, or that the SuperAgent stands in', () => {
  assert.equal(leadLine(web(), AGENTS), 'No lead: the SuperAgent leads web');
  assert.equal(leadLine(web('ada'), AGENTS), 'Led by Ada');
  // A lead that is not among the project's agents (removed, moved) reads as no lead, as the server
  // clears it (reconcileLeads) and routes to the SuperAgent at once.
  assert.equal(leadLine(web('gone'), AGENTS), 'No lead: the SuperAgent leads web');
  assert.equal(projectLead(web('ivy'), AGENTS)?.name, 'Ivy');
});

test('the tag on the lead\'s own card only: "leads <project>"', () => {
  assert.equal(leadTag(AGENTS[0], web('ada')), 'leads web');
  assert.equal(leadTag(AGENTS[1], web('ada')), null, 'not on another card');
  assert.equal(leadTag(AGENTS[0], web()), null, 'no lead, no tag');
  assert.equal(leadTag(AGENTS[0], undefined), null);
});

test('the submenu offers every agent that works on the project, all-projects agents too, never the SuperAgent or a paired machine\'s (the server\'s rule)', () => {
  const own = (a: Agent) => ({ ...a, projectIds: ['p-web'] }) as Agent;
  const list = [
    { ...agent('al', 'Al'), projectIds: null } as Agent, // all projects: worksOn accepts it (Kai, MINOR 1); listed after the project's own
    ...AGENTS.map(own),
    { ...agent('oz', 'Oz'), projectIds: ['p-site'] } as Agent, // another project only
    { ...agent('super', 'SuperAgent', 'super'), projectIds: null } as Agent,
    { ...agent('mach_0123abcd--pip', 'Pip'), projectIds: null } as Agent,
  ];
  assert.deepEqual(leadChoices(web(), list).map(a => a.id), ['ada', 'gus', 'ivy', 'al']);
  // An all-projects lead is named on the line, not read as no lead.
  assert.equal(leadLine(web('al'), leadChoices(web(), list)), 'Led by Al');
});

test('picking and clearing the lead: PATCH /api/projects/:id/lead with leadId, or null; nothing sent when it stays the same', async () => {
  const sent: { method: string; url: string; body: unknown }[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    sent.push({ method: String(init.method), url, body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify(web((sent.at(-1)!.body as { leadId: string | null }).leadId ?? undefined)), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  try {
    assert.equal(await chooseLead(web(), 'ada'), true);
    assert.equal(await chooseLead(web('ada'), null), true);
    assert.equal(await chooseLead(web('ada'), 'ada'), true, 'the lead already in force');
    assert.equal(await chooseLead(web(), null), true, 'None while there is none');
    // The sidebar's save is wrapped in the store's attempt, which answers undefined after its toast.
    assert.equal(await chooseLead(web(), 'gus', async () => undefined), false, 'a failed save reports false');
  } finally {
    globalThis.fetch = real;
  }
  assert.deepEqual(sent, [
    { method: 'PATCH', url: '/api/projects/p-web/lead', body: { leadId: 'ada' } },
    { method: 'PATCH', url: '/api/projects/p-web/lead', body: { leadId: null } },
  ]);
  // The server's route is the one the client calls; it broadcasts the project, which the store upserts,
  // so every sidebar shows the new lead without a reload.
  assert.match(read('rust/podcode-core/src/core/routes.rs'), /Method::PATCH,\s*"\/api\/projects\/:id\/lead"/);
  assert.match(read('web/store.ts'), /case 'project':\s*return \{ \.\.\.snapshot, projects: upsertById<Project>\(snapshot\.projects, event\.project\) \};/);
});

test('the sidebar wires it: the Lead row in every ProjectMenu, the line above the agents, the tag in the card\'s role slot', () => {
  const src = read('web/sidebar/Sidebar.tsx');
  assert.match(src, /<LeadRow project=\{project\} agents=\{agents\} close=\{onClose\} \/>/, 'ProjectMenu has the Lead row');
  assert.equal((src.match(/<ProjectMenu project=\{project\} agents=\{/g) ?? []).length, 3, 'every place the menu opens passes the project\'s agents');
  assert.match(src, /<SubmenuRow icon=\{Workflow\} title="Lead" value=\{lead \? lead\.name : 'SuperAgent'\}/);
  assert.match(src, /title="None" hint="The SuperAgent leads" current=\{!lead\} onSelect=\{\(\) => pick\(null\)\}/);
  assert.match(src, /\{leadLine\(project, leadChoices\(project, agents \?\? \[\]\)\)\}/);
  assert.match(src, /leads=\{leadTag\(agent, project\)\}/);
  // The tag stays inside the role span, which gives way first: the card's name line stays one line (ACH-D87).
  assert.match(src, /shrink-\[999\] truncate text-\[11\.5px\] text-content\/40" title=\{leads \? `\$\{rolePreset\(agent\.role\)\.name\} · \$\{leads\}` : undefined\}>\{rolePreset\(agent\.role\)\.name\}\{leads \?/, 'the full words on hover when the column truncates them');
});

test('a long Lead list stays inside the window and scrolls; the shared Submenu keeps its default', () => {
  const src = read('web/sidebar/Sidebar.tsx');
  assert.match(src, /<Submenu key=\{String\(sub\.focus\)\} anchor=\{sub\.anchor\} focus=\{sub\.focus\} width=\{232\} constrainHeight label=\{`Lead of/, 'the Lead submenu turns it on');
  const parts = read('web/issues/issueParts.tsx');
  assert.match(parts, /role = 'menu', constrainHeight = false, children \}/, 'off by default for every other submenu');
  assert.match(parts, /constrainHeight=\{constrainHeight\}/);
  assert.match(parts, /className=\{cx\('p-1\.5 font-sans', constrainHeight && 'overflow-y-auto overscroll-contain'\)\}/, 'it scrolls when kept in');
  // No other Submenu in web/ opts in.
  for (const file of ['web/issues/issueParts.tsx', 'web/issues/IssueFilters.tsx']) assert.doesNotMatch(read(file).replace(/role = 'menu', constrainHeight = false/, ''), /<Submenu[^>]*constrainHeight/);
});

