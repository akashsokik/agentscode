import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { agentLook, assignLooks, cleanLook, freshLook, isLook, isSuperPair, lookFromId, migrateLooks, type AvatarLook } from '../shared/avatar.ts';
import { normalizeProjectIds } from '../shared/agentProjects.ts';
import { engineProblem, serviceTiers, versionBelow } from '../shared/engines.ts';
import type { EngineInfo, EngineKind, EngineModels } from '../shared/types.ts';

// ACH-345: what a new agent must be, from TypeScript, for the Rust port (podcode_core::agent_rules,
// replayed in rust/podcode-core/src/agent_rules_tests.rs). Regenerate with PODCODE_WRITE_GOLDEN=1.

const GOLDEN = path.join(import.meta.dirname, '..', 'rust', 'podcode-core', 'fixtures', 'core-lifecycle', 'agent-rules.json');

/** A fixed sequence for Math.random, so freshLook's picks are the same in both languages. */
function sequence(values: number[]): () => number {
  let i = 0;
  return () => values[i++ % values.length];
}

function golden(): unknown {
  const ids = ['', 'a', '6f1c2b0e-1d2c-4f7a-9a0b-1c2d3e4f5a6b', 'agent-ada', 'Ünïcode 😀'];
  const looks = [null, 'x', {}, { shape: 'disc', color: 'teal', eyes: 'round' }, { shape: 'circle', color: 'rose', eyes: 'tall', extra: 1 }, { shape: 'disc', color: 'nope', eyes: 'round' }, { shape: 'block', color: 'teal', eyes: 'wide' }, { shape: 'bucket', color: 'violet', eyes: 'round' }];
  const agents = [
    { id: 'a1', role: 'super', avatar: { shape: 'disc', color: 'teal', eyes: 'round' } },
    { id: 'a2', avatar: { shape: 'bucket', color: 'violet', eyes: 'round' } },
    { id: 'a3', avatar: { shape: 'block', color: 'rose', eyes: 'wide' } },
    { id: 'a4' },
    { id: 'a5', avatar: { shape: 'pebble', color: 'sky', eyes: 'tall' } },
  ];
  const takenSets: AvatarLook[][] = [
    [],
    [{ shape: 'disc', color: 'teal', eyes: 'round' }, { shape: 'disc', color: 'orange', eyes: 'round' }],
    // Every colour of every choosable shape taken: the pool is empty, so a random pick.
    ['disc', 'pentagon', 'pick', 'tile', 'dome', 'bean', 'arch', 'almond', 'slice', 'bucket', 'kite', 'cloud'].flatMap(shape => ['teal', 'orange', 'indigo', 'violet', 'rose', 'amber', 'green', 'sky', 'coral', 'slate', 'olive', 'plum', 'red', 'yellow', 'mint', 'cyan', 'magenta', 'pink'].map(color => ({ shape, color, eyes: 'round' }) as AvatarLook)),
  ];
  const randoms = [[0], [0.5, 0.25, 0.99], [0.999999, 0.1, 0.7]];
  const fresh = takenSets.flatMap((taken, t) => randoms.map((r, i) => ({ taken: t, random: i, look: freshLook(taken, sequence(r)) })));
  const projectIds = [[undefined, undefined], [null, 'x'], [undefined, 'p1'], [undefined, ''], [[], undefined], [['a', '', 'a', 'b', 3], undefined], ['p2', 'ignored'], [7, undefined], [undefined, null]];
  const info = (o: Partial<EngineInfo>): EngineInfo => ({ available: true, path: '/x', version: '1.0.0', ...o });
  const engineCases: [EngineKind, EngineInfo | undefined, boolean][] = [
    ['claude', undefined, false], ['codex', { available: false, path: null, version: null }, false], ['claude', info({}), true],
    ['antigravity', info({ version: '1.5.20' }), false], ['antigravity', info({ version: '1.5.21' }), false], ['antigravity', info({ version: 'weird' }), false],
    ['orcacode', info({ version: '0.9.9' }), false], ['orcacode', info({ version: '0.10.0' }), true], ['orcacode', info({ version: '0.10.0', addDir: true }), true], ['orcacode', info({ version: '' }), false],
  ];
  const versions = [['1.2.3', '1.2.4'], ['1.10.0', '1.9.0'], ['1.2', '1.2.0'], ['v1.2.3', '1.2.4'], ['1.2.3-beta', '1.2.4'], ['1.2.3', '1.2.3'], ['2.0.0x', '2.0.1']];
  const catalog: EngineModels = { defaultLabel: 'Fast', defaultEffort: null, efforts: [], discovered: true, models: [{ value: 'm1', label: 'Fast', serviceTiers: [{ id: 'flex', label: 'Flex' }] }, { value: 'm2', label: 'Big' }] } as unknown as EngineModels;
  const tiers = ['', 'm1', 'm2', 'nope'].map(model => ({ model, tiers: serviceTiers({ model }, catalog) }));
  // manager.ts init's looks (ACH-380): first-set names moved, then agents with none get one each.
  const teams: { id: string; role?: string; avatar?: unknown }[][] = [
    agents,
    [
      { id: 'b1', avatar: { shape: 'circle', color: 'teal', eyes: 'round' } },
      { id: 'b2', avatar: { shape: 'squircle', color: 'orange', eyes: 'tall', extra: true } },
      { id: 'b3', avatar: { shape: 'triangle', color: 'nope', eyes: 'wide' } },
      { id: 'b4', avatar: null },
      { id: 'b5', role: 'super' },
      { id: 'b6' },
      { id: 'b7', avatar: 'disc' },
      { id: 'b8', avatar: { shape: 'tile', color: 'rose', eyes: 'round', extra: 1 } },
      { id: 'b9', avatar: { shape: 'pebble', color: 'green', eyes: 'round' } },
      { id: 'b10', role: 'super', avatar: { shape: 'blob', color: 'violet', eyes: 'round' } },
    ],
  ];
  const looks2 = teams.map((team, t) => ({
    team: t,
    isLook: team.map(a => isLook(a.avatar)),
    migrated: [...migrateLooks(team)],
    assigned: randoms.map((r, i) => ({ random: i, looks: [...assignLooks(team, sequence(r))] })),
  }));
  return {
    fromId: ids.map(id => ({ id, look: lookFromId(id) })),
    clean: looks.map(value => ({ value, look: cleanLook(value) })),
    superPair: ['disc', 'block', 'bucket'].flatMap(shape => ['violet', 'teal'].map(color => ({ shape, color, is: isSuperPair({ shape, color } as AvatarLook) }))),
    agentLooks: agents.map(agent => ({ agent, look: agentLook(agent) })),
    takenSets, randoms, fresh,
    projectIds: projectIds.map(([raw, legacy]) => ({ raw: raw === undefined ? '<undefined>' : raw, legacy: legacy === undefined ? '<undefined>' : legacy, ids: (ids => (ids === undefined ? '<undefined>' : ids))(normalizeProjectIds(raw, legacy)) })),
    engines: engineCases.map(([engine, i, beyond]) => ({ engine, info: i ?? null, beyond, problem: engineProblem(engine, i, beyond) })),
    versions: versions.map(([a, b]) => ({ a, b, below: versionBelow(a, b) })),
    catalog, tiers,
    teams, looks: looks2,
  };
}

test('the agent-rules golden matches what TypeScript gives', () => {
  const now = `${JSON.stringify(golden(), null, 2)}\n`;
  if (process.env.PODCODE_WRITE_GOLDEN === '1') {
    fs.mkdirSync(path.dirname(GOLDEN), { recursive: true });
    fs.writeFileSync(GOLDEN, now);
  }
  assert.equal(fs.readFileSync(GOLDEN, 'utf8'), now, 'the agent rules changed: regenerate the golden (PODCODE_WRITE_GOLDEN=1)');
});
