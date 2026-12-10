import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { alignHints, channelRecipients, findMentions, joinPath, mentionContext, parseHints, type MentionAgent, type MentionProject } from '../shared/mentions.ts';
import { injectSkillPrompt, skillNamesInText } from '../shared/composer.ts';
import { isIdeCommand, parseCommand } from '../shared/commands.ts';
import { rolePreset } from '../shared/roles.ts';
import { clip } from '../server/agents/describe.ts';
import { HttpError } from '../server/errors.ts';
import type { Agent, AgentRole, Project } from '../shared/types.ts';
import { harness, projectDir } from './helpers.ts';

// ACH-335 (R11c2): what TypeScript prepares from a user's message, for the Rust port
// (rust/podcode-core/src/prompts) to replay byte for byte. Two parts:
// - `pure`: shared/mentions.ts, the skill and command helpers and describe.ts clip, on a table of
//   texts chosen for their traps (UTF-16 offsets, names that lower to another length, code, paths,
//   picks on a shared name, a paired Mac's clashing name, more than ten issue keys);
// - `sends`: the real manager.send (deliverSend), with images, issues, a paired Mac and skills,
//   recording the prompt and images the engine got, the transcript's mentions, or the error.
// If any of those change on purpose, regenerate it (PODCODE_WRITE_GOLDEN=1).

const GOLDEN = path.join(import.meta.dirname, '..', 'rust', 'podcode-core', 'fixtures', 'prompt-prep', 'oracle.json');
const roleName = (role: string) => rolePreset(role as AgentRole).name;

const MINI = { id: 'mach_1a2b3c4d', name: 'Office-Mac-mini.local' };
const AGENTS: MentionAgent[] = [
  { id: 'ada', name: 'Ada', role: 'dev', projectIds: ['web'] },
  { id: 'ada-l', name: 'Ada Lovelace', role: 'lead', projectIds: ['web', 'api'] },
  { id: 'web-agent', name: 'web', role: 'reviewer', projectIds: null },
  { id: 'istanbul', name: 'İstanbul', role: 'mystery' },
  { id: 'odys', name: 'ΟΔΥΣΣΕΥΣ', role: '' },
  { id: `${MINI.id}--ada`, name: 'ada', role: 'tester', projectIds: [`${MINI.id}--site`], machine: MINI },
  { id: `${MINI.id}--kai`, name: 'Kai', role: 'super', projectIds: [], machine: MINI },
];
const PROJECTS: MentionProject[] = [
  { id: 'web', name: 'web', path: '/Users/me/web/' },
  { id: 'api', name: 'api server', path: '/Users/me/api' },
  { id: `${MINI.id}--site`, name: 'site', path: '/Users/mini/site', machine: MINI },
];
const ISSUES = [
  ...Array.from({ length: 12 }, (_, i) => ({ key: `ACH-${i + 1}`, title: `Fix "thing"  ${i + 1}\n now`, status: ['todo', 'in_review', 'done', 'odd_status'][i % 4], projectId: i % 3 ? 'web' : null })),
  { key: 'ACH-1', title: 'A later ACH-1 wins', status: 'canceled', projectId: 'api' },
];

const TEXTS = [
  '@Ada and @Ada Lovelace, please look',
  '@web is both a project and an agent; @web/app.ts is a file, @web. ends a sentence',
  'mail me at ada@example.com or see a/@Ada and `@Ada` and ```\n@Ada\n``` then @Ada',
  'inline ``` `@Ada` ``` @Ada and ``@Ada``',
  '@all hands, @channel, @here!, @allison and @everyone',
  '@İstanbul and @i̇stanbul and @istanbul',
  '@ΟΔΥΣΣΕΥΣ and @οδυσσευς and @οδυσσεύς',
  '😀@Ada 😀 @Ada😀 @Ada-x @Ada_x',
  'Ask @Kai and @ada about ACH-1, ACH-2, ACH-02, XACH-3, ACH-0, ACH-4x and ACH-3',
  Array.from({ length: 14 }, (_, i) => `ACH-${i + 1}`).join(' '),
  '@web/../../etc/passwd and @web/./src//main.rs and @api server/x and @nope/y and @web/',
  '@./file.ts @../up @@Ada @-Ada @src/a.ts), @src/b.ts\'" @x.y',
  '',
  'no mentions here',
];
const HINTS: unknown[] = [
  undefined,
  [{ kind: 'project', id: 'web', name: 'web', start: 0 }],
  [{ kind: 'agent', id: 'web-agent', name: 'web', start: 3 }, { kind: 'project', id: 'web', name: 'Web', start: 50 }],
  [{ kind: 'agent', id: `${MINI.id}--ada`, name: 'Ada', start: 40 }, { kind: 'agent', id: 'ada', name: 'ada', start: 0 }],
  [{ kind: 'bogus', id: 'x', name: 'x', start: 0 }, { kind: 'agent', id: 1, name: 'x', start: 0 }, { kind: 'agent', id: 'x', name: 'x', start: -1 }, { kind: 'agent', id: 'x', name: 'x', start: 1.5 }, null, 'str'],
];

function pure(): unknown {
  const mentions = [];
  for (const text of TEXTS) {
    for (const rawHints of HINTS) {
      for (const channel of [false, true]) {
        const parsed = parseHints(rawHints);
        const hints = alignHints(text, parsed);
        const refs = findMentions(text, { agents: AGENTS, projects: PROJECTS, channel, hints });
        const context = mentionContext(refs, { agents: AGENTS, projects: PROJECTS, issues: ISSUES as never, roleName, channel }, text);
        const recipients = channelRecipients(text, ['ada', 'web-agent', `${MINI.id}--ada`], { agents: AGENTS, projects: PROJECTS, hints });
        mentions.push({ text, hints: rawHints ?? null, channel, parsed, aligned: hints, refs, context, recipients });
      }
    }
  }
  const joins = [['/a/b/', 'c/./d'], ['/a', '../x'], ['/a', 'x/../../y'], ['/a//', ''], ['C:\\w', 'x\\y'], ['/a', 'x/..']].map(([base, rel]) => ({ base, rel, out: joinPath(base, rel) }));
  const skillTexts = ['/review this', 'run /review and /lint:fix\tnow /review', 'a/b /c/d /e. /f', '/9x /_no /ok-1.2:3', 'path /Users/me/app ok', '/end', ' /lead  '];
  const skills = skillTexts.map(text => ({ text, names: skillNamesInText(text) }));
  const injects = [
    { text: 'do it', skills: [{ name: 'review', body: '  Step one.\n\nStep two.  ' }, { name: 'empty', body: ' \n ' }] },
    { text: 'nothing', skills: [{ name: 'empty', body: '' }] },
  ].map(c => ({ ...c, out: injectSkillPrompt(c.text, c.skills) }));
  const commands = ['/clear', '  /NEW  ', '/reset now', '/clear/x', '/Users/me/app', 'hello', '/', '/clear\u00a0x', '/new\n'].map(text => ({ text, parsed: parseCommand(text), ide: isIdeCommand(text) }));
  const clips = ['short', `${'x'.repeat(279)}😀tail`, `${'y'.repeat(278)}😀tail`, '  a\n\tb  ', 'z'.repeat(281)].map(text => ({ text, out: clip(text.replace(/\s+/g, ' '), 280) }));
  return { agents: AGENTS, projects: PROJECTS, issues: ISSUES, mentions, joins, skills, injects, commands, clips };
}

const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
const JPG = Buffer.from('ffd8ffe000104a464946', 'hex');

async function sends(): Promise<unknown> {
  // OrcaCode needs 0.10 or newer to start; the harness's fake engines say 0.0.0.
  const h = harness({ orcacode: { available: true, path: '/usr/bin/false', version: '0.10.0' } });
  const quiet = console.error;
  console.error = () => {};
  try {
    const m = h.manager as unknown as Record<string, any>;
    const web = h.manager.addProject({ path: projectDir(h.dir, 'web') });
    const api = h.manager.addProject({ path: projectDir(h.dir, 'api-server') });
    // Each skills agent works in its own folder: commandsFor keeps a catalog for 10 s per folder.
    const skillDirs: Record<string, Record<string, string>> = {
      codexsk: { '.codex/skills/review/SKILL.md': '---\nname: review\ndescription: Review it\n---\n\n  Read the diff.\nReport findings.  \n', '.agents/skills/lint/SKILL.md': '---\nname: lint:fix\n---\nFix lint.\n', '.codex/skills/empty/SKILL.md': '---\nname: empty\n---\n   \n' },
      orcask: { '.orca/skills/plan/SKILL.md': '# Plan\nWrite the plan.\n', 'skills/hidden/SKILL.md': '---\nuser-invocable: false\n---\nNo.\n' },
    };
    const projectsBySkill: Record<string, Project> = {};
    for (const [name, files] of Object.entries(skillDirs)) {
      const dir = projectDir(h.dir, name);
      for (const [rel, body] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
        fs.writeFileSync(path.join(dir, rel), body);
      }
      projectsBySkill[name] = h.manager.addProject({ path: dir });
    }
    const rhea = await h.manager.create({ name: 'Rhea', engine: 'claude', projectIds: [web.id] });
    const ada = await h.manager.create({ name: 'Ada', engine: 'claude', role: 'dev', projectIds: [web.id, api.id] });
    const roam = await h.manager.create({ name: 'Roam', engine: 'claude', role: 'scout', projectIds: null });
    const codex = await h.manager.create({ name: 'Cody', engine: 'codex', projectIds: [projectsBySkill.codexsk.id] });
    const orca = await h.manager.create({ name: 'Orca', engine: 'orcacode', projectIds: [projectsBySkill.orcask.id] });
    const claudeSk = await h.manager.create({ name: 'Clau', engine: 'claude', projectIds: [projectsBySkill.codexsk.id] });
    h.manager.addIssue({ text: 'Fix the "login" page', projectId: web.id });
    h.manager.addIssue({ text: 'Nowhere issue' });
    const miniAda = { id: `${MINI.id}--a1`, name: 'Ada', role: 'reviewer', projectIds: [`${MINI.id}--p9`], machine: MINI } as unknown as Agent;
    const miniOdd = { id: `${MINI.id}--a2`, name: 'Zed', role: 'nonsense', projectIds: null, machine: MINI } as unknown as Agent;
    const miniSite = { id: `${MINI.id}--p9`, name: 'site', path: '/Users/mini/site', machine: MINI } as unknown as Project;
    h.manager.pairedMentions = () => ({ agents: [miniAda, miniOdd], projects: [miniSite] });

    const images: Record<string, { id: string; base64: string }[]> = {};
    const upload = (agentId: string, body: Buffer, name: string) => {
      const saved = h.manager.saveAttachment(agentId, body, name);
      (images[agentId] ??= []).push({ id: saved.id, base64: body.toString('base64') });
      return saved.id;
    };
    const png = upload(rhea.id, PNG, 'shot%20one.png');
    const jpg = upload(rhea.id, JPG, 'C:\\pics\\two.jpg');
    const others = [upload(rhea.id, PNG, 'a'), upload(rhea.id, PNG, 'b'), upload(rhea.id, PNG, 'c')];

    const cases: { agent: string; text?: unknown; images?: unknown; hints?: unknown; origin?: 'local' | 'device' }[] = [
      { agent: rhea.id, text: '  Hello @Ada, see @web and WEB-1, ALL-1, WEB-01 and ACH-2  ' },
      { agent: rhea.id, text: '@Ada and @Ada compare', hints: [{ kind: 'agent', id: miniAda.id, name: 'Ada', start: 0 }, { kind: 'agent', id: ada.id, name: 'Ada', start: 9 }] },
      { agent: rhea.id, text: '@Ada and @Zed and @site, from a device', origin: 'device' },
      { agent: rhea.id, text: '@Zed works where? @site is where', hints: [{ kind: 'agent', id: miniAda.id, name: 'Ada', start: 0 }] },
      { agent: rhea.id, text: '@Roam @Rhea @Cody and @api-server/src/x.ts' },
      { agent: rhea.id, text: 'Look', images: [png, { id: jpg, name: 'renamed%2Fby%20user.jpg' }] },
      { agent: rhea.id, text: '', images: [png] },
      { agent: rhea.id, text: '   ', images: [png, jpg] },
      { agent: rhea.id, text: '' },
      { agent: rhea.id, text: null },
      { agent: rhea.id, text: 42 },
      { agent: rhea.id, text: 'x'.repeat(100_001) },
      { agent: rhea.id, text: `${'😀'.repeat(50_000)}` },
      { agent: rhea.id, text: `${'😀'.repeat(50_001)}` },
      { agent: rhea.id, text: '/clear' },
      { agent: rhea.id, text: '/New  please' },
      { agent: rhea.id, text: 'x', images: 'not a list' },
      { agent: rhea.id, text: 'x', images: [png, jpg, ...others] },
      { agent: rhea.id, text: 'x', images: ['00000000-0000-0000-0000-000000000000.png'] },
      { agent: rhea.id, text: 'x', images: [{ name: 'no id' }] },
      { agent: rhea.id, text: 'x', images: null },
      { agent: rhea.id, text: `A long one ${'word '.repeat(80)}end` },
      { agent: codex.id, text: 'please /review and /lint:fix and /empty and /missing now' },
      { agent: codex.id, text: '/review' },
      { agent: orca.id, text: '/plan the work, then /hidden' },
      { agent: claudeSk.id, text: '/review stays as typed' },
      { agent: codex.id, text: 'no skills here' },
    ];
    const out = [];
    for (const c of cases) {
      const latest = () => h.runners.get(c.agent)?.at(-1);
      const before = latest()?.sent.length ?? 0;
      let result: unknown;
      try {
        await h.manager.send(c.agent, c.text, c.images, c.hints, c.origin ?? 'local');
        const sent = latest()!.sent;
        assert.equal(sent.length, before + 1);
        const last = sent[sent.length - 1];
        const entry = h.manager.entries(c.agent).filter(e => e.kind === 'user').at(-1) as { text: string; images?: unknown; mentions?: unknown };
        result = {
          ok: {
            prompt: last.text,
            task: { summary: last.task?.summary, source: last.task?.source },
            files: (last.images ?? []).map(i => ({ path: path.relative(path.join(h.store.dataDir, 'attachments'), i.path).split(path.sep).join('/'), mediaType: i.mediaType })),
            text: entry.text,
            images: entry.images ?? null,
            mentions: entry.mentions ?? null,
          },
        };
        if (latest()!.busy) latest()!.complete();
      } catch (err) {
        result = { error: { status: err instanceof HttpError ? err.status : 500, message: (err as Error).message } };
      }
      out.push({ ...c, text: c.text === undefined ? null : c.text, images: c.images ?? null, hints: c.hints ?? null, origin: c.origin ?? 'local', result });
    }
    const lookup = h.manager.mentionLookup();
    const engines = Object.fromEntries([rhea, ada, roam, codex, orca, claudeSk].map(a => [a.id, a.engine]));
    const workspaces = Object.fromEntries(Object.entries(projectsBySkill).map(([name, p]) => [[codex, orca, claudeSk].find(a => a.projectIds?.[0] === p.id)!.id, name]));
    const recorded = JSON.stringify({ lookup, paired: { agents: [miniAda, miniOdd], projects: [miniSite] }, engines, images, skillDirs, workspaces, cases: out });
    // Ids are random and folders temporary: each becomes a fixed alias, image ids still shaped
    // like stored ones (a uuid and the extension).
    const aliases: [string, string][] = [
      ...[rhea, ada, roam, codex, orca, claudeSk].map(a => [a.id, `agent-${a.name.toLowerCase()}`] as [string, string]),
      ...[web, api, ...Object.values(projectsBySkill)].map(p => [p.id, `project-${path.basename(p.path)}`] as [string, string]),
      ...Object.values(images).flat().map((img, i) => [img.id.slice(0, 36), `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`] as [string, string]),
      [h.dir, '/tmp/harness'],
    ];
    let stable = recorded;
    for (const [from, to] of aliases) stable = stable.split(from).join(to);
    return JSON.parse(stable);
  } finally {
    console.error = quiet;
    await h.manager.shutdown();
  }
}

test('the prompt-prep golden matches what TypeScript prepares from a message', async () => {
  const now = `${JSON.stringify({ pure: pure(), sends: await sends() }, null, 2)}\n`;
  if (process.env.PODCODE_WRITE_GOLDEN === '1') {
    fs.mkdirSync(path.dirname(GOLDEN), { recursive: true });
    fs.writeFileSync(GOLDEN, now);
  }
  assert.equal(fs.readFileSync(GOLDEN, 'utf8'), now, 'deliverSend or shared/mentions.ts changed: regenerate the golden (PODCODE_WRITE_GOLDEN=1)');
});
