import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AGENT_SHAPES, agentLook, assignLooks, AVATAR_COLORS, AVATAR_EYE_AT, AVATAR_EYES, AVATAR_FILL, AVATAR_HEAD, AVATAR_HEADS, AVATAR_PATH, AVATAR_PILL, AVATAR_SHAPE_NAMES, AVATAR_SHAPES, AVATAR_TILT,
  AVATAR_INK, AVATAR_LEAD_INK, avatarEyeTurn, avatarGallery, avatarMarkup, avatarMood, avatarParts, CHOOSABLE_SHAPES, cleanLook, freshLook, ID_COLORS, isLook, isSmallAvatar, isSuperPair, LEGACY_SHAPES, LEAD_INK_DARK, LEAD_INK_LIGHT, lookFromId, migrateLooks, SUPER_LOOK,
  type AvatarLook, type AvatarShape,
} from '../shared/avatar.ts';
import fs from 'node:fs';
import path from 'node:path';
import { ContractHttpError, startRust } from './contract/target.ts';
import { seedHome } from './contract/homes/homes.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

await ensureRustTestBinaries();

test('the set: thirteen shapes drawing twelve heads, eighteen colours; looks from ids keep to the first eleven shapes and twelve colours', () => {
  assert.equal(AVATAR_SHAPES.length, 13);
  assert.equal(AGENT_SHAPES.length, 11, 'the same eleven as before, so no look from an id changes');
  assert.ok(!AGENT_SHAPES.includes('cloud') && !AGENT_SHAPES.includes('block'), 'a look from an id is never the Cloud or the Block');
  assert.deepEqual([...CHOOSABLE_SHAPES], AVATAR_SHAPES.filter(s => s !== 'block'), 'a new agent and the picker may have any but the Block: the Cloud draws its own head (Ears)');
  assert.deepEqual(SUPER_LOOK, { shape: 'block', color: 'violet', eyes: 'round' });
  assert.equal(AVATAR_COLORS.length, 18);
  assert.deepEqual([...ID_COLORS], ['teal', 'orange', 'indigo', 'violet', 'rose', 'amber', 'green', 'sky', 'coral', 'slate', 'olive', 'plum'], 'the first twelve, as before');
  assert.deepEqual(AVATAR_COLORS.slice(12), ['red', 'yellow', 'mint', 'cyan', 'magenta', 'pink'], 'six added with the bot heads (ACH-D158)');
  assert.equal(AVATAR_HEADS.length, 12);
  assert.deepEqual(new Set(Object.values(AVATAR_HEAD)), new Set(AVATAR_HEADS), 'every head is drawn from a shape');
  assert.deepEqual(AVATAR_SHAPES.filter(s => AVATAR_HEAD[s] === AVATAR_HEAD.block), ['bucket', 'block'], 'only the Bucket shares a head, the SuperAgent\'s Square');
  for (const shape of AVATAR_SHAPES) {
    assert.ok(AVATAR_PATH[shape] && AVATAR_SHAPE_NAMES[shape] && AVATAR_EYE_AT[shape] && Number.isFinite(AVATAR_TILT[shape]), shape);
  }
  assert.equal(new Set(Object.values(AVATAR_PATH)).size, 13, 'every shape has its own outline');
  assert.equal(new Set(Object.values(AVATAR_FILL)).size, 18, 'every colour is its own');
});

test('a look from an id is the same as before the bot heads: the colours added do not move it', () => {
  // Recorded on main 75b8c2f, before the colours grew to eighteen.
  const before: Record<string, AvatarLook> = {
    'a': { shape: 'almond', color: 'violet', eyes: 'wide' },
    'agent-1': { shape: 'arch', color: 'indigo', eyes: 'round' },
    'cdb59a7a-84f4-4111-8ab9-4ffd132b0586': { shape: 'bean', color: 'teal', eyes: 'tall' },
    '38c33798-bd5e-493b-bdd6-c1fd811c37b3': { shape: 'kite', color: 'amber', eyes: 'round' },
    'mach_1a2b3c4d--pip': { shape: 'kite', color: 'green', eyes: 'wide' },
    'e12f2270-b1bf-4613-a24f-15c689e20ce8': { shape: 'tile', color: 'green', eyes: 'wide' },
    'x9': { shape: 'almond', color: 'amber', eyes: 'tall' },
    'removed-agent': { shape: 'tile', color: 'teal', eyes: 'round' },
  };
  for (const [id, look] of Object.entries(before)) assert.deepEqual(lookFromId(id), look, id);
});

test('a look comes from the id when none is stored: the same every time, valid, varied, never the Cloud', () => {
  const ids = Array.from({ length: 400 }, (_, i) => `agent-${i}-${(i * 7919).toString(36)}`);
  for (const id of ids) {
    const look = lookFromId(id);
    assert.deepEqual(lookFromId(id), look, 'stable across calls (and restarts: it is only a hash)');
    assert.ok(isLook(look));
    assert.notEqual(look.shape, 'cloud');
  }
  assert.equal(new Set(ids.map(id => lookFromId(id).shape)).size, AGENT_SHAPES.length, 'every agent shape turns up');
  assert.equal(new Set(ids.map(id => lookFromId(id).color)).size, ID_COLORS.length, 'every one of the first twelve colours turns up');
  assert.equal(new Set(ids.map(id => lookFromId(id).eyes)).size, AVATAR_EYES.length);
  // The fallback: no stored look, or one that cannot be read, is the look from the id.
  assert.deepEqual(agentLook({ id: 'x' }), lookFromId('x'));
  assert.deepEqual(agentLook({ id: 'x', avatar: { shape: 'nope' } }), lookFromId('x'));
  assert.deepEqual(agentLook({ id: 'x', avatar: null }), lookFromId('x'));
});

test('stored looks are validated and cleaned; the SuperAgent always looks like itself', () => {
  assert.deepEqual(cleanLook({ shape: 'kite', color: 'teal', eyes: 'tall', extra: 1 }), { shape: 'kite', color: 'teal', eyes: 'tall' });
  assert.equal(cleanLook({ shape: 'star', color: 'teal', eyes: 'tall' }), null);
  assert.equal(cleanLook({ shape: 'kite', color: '#fff', eyes: 'tall' }), null);
  assert.equal(cleanLook({ shape: 'kite', color: 'teal', eyes: 'crossed' }), null);
  assert.equal(cleanLook({ shape: 'constructor', color: 'teal', eyes: 'tall' }), null, 'only the listed old names are mapped');
  assert.equal(cleanLook('kite'), null);
  assert.equal(cleanLook(null), null);
  assert.deepEqual(agentLook({ id: 'x', role: 'super', avatar: { shape: 'disc', color: 'teal', eyes: 'round' } }), SUPER_LOOK);
  assert.deepEqual(agentLook({ id: 'x', avatar: { shape: 'disc', color: 'teal', eyes: 'round' } }), { shape: 'disc', color: 'teal', eyes: 'round' });
});

test('a look stored under a first-set shape name moves to the nearest new shape, colour and eyes kept', () => {
  const expected: Record<string, AvatarShape> = { circle: 'disc', squircle: 'tile', triangle: 'dome', pebble: 'bean', capsule: 'arch', pentagon: 'pentagon', blob: 'cloud', diamond: 'almond' };
  assert.deepEqual({ ...LEGACY_SHAPES }, expected, 'Bun, Lumpy square, Gumdrop, Pebble, Bulb, Clover, Cloud, Leaf');
  for (const [old, shape] of Object.entries(expected)) {
    for (const color of ['teal', 'slate', 'coral'] as const) {
      assert.deepEqual(cleanLook({ shape: old, color, eyes: 'wide' }), { shape, color, eyes: 'wide' }, `${old} in ${color}`);
      assert.deepEqual(agentLook({ id: 'a', avatar: { shape: old, color, eyes: 'tall' } }), { shape, color, eyes: 'tall' }, 'drawn right even before it is rewritten');
    }
  }
  // Only looks that read differently are rewritten; the rest, and agents with none, are left alone.
  const moved = migrateLooks([
    { id: 'old', avatar: { shape: 'pebble', color: 'green', eyes: 'round' } },
    { id: 'new', avatar: { shape: 'kite', color: 'plum', eyes: 'round' } },
    { id: 'none' },
    { id: 'broken', avatar: { shape: 'star', color: 'green', eyes: 'round' } },
    { id: 'extra', avatar: { shape: 'circle', color: 'rose', eyes: 'tall', junk: true } },
  ]);
  assert.deepEqual([...moved], [['old', { shape: 'bean', color: 'green', eyes: 'round' }], ['extra', { shape: 'disc', color: 'rose', eyes: 'tall' }]]);
});

test('a new agent gets a head and colour no one else has while any is free', () => {
  const taken = CHOOSABLE_SHAPES.flatMap(shape => AVATAR_COLORS.map(color => ({ shape, color, eyes: 'round' as const })))
    .filter(l => !(l.shape === 'bean' && l.color === 'green'));
  const look = freshLook(taken, () => 0.5);
  assert.equal(`${look.shape}:${look.color}`, 'bean:green', 'the only free pair');
  // The Block and the Bucket draw the same head: a Bucket in a colour a Block has is taken too.
  const onlySquare = freshLook(CHOOSABLE_SHAPES.filter(s => s !== 'bucket').flatMap(shape => AVATAR_COLORS.map(color => ({ shape, color, eyes: 'round' as const }))).concat([{ shape: 'block', color: 'teal', eyes: 'round' }]), () => 0.5);
  assert.equal(onlySquare.shape, 'bucket');
  assert.ok(onlySquare.color !== 'teal' && onlySquare.color !== SUPER_LOOK.color, 'not the Square in teal (taken by a Block) nor in violet (the SuperAgent\'s)');
  const all: AvatarLook[] = [...taken, { shape: 'bean', color: 'green', eyes: 'round' }];
  for (const r of [0, 0.3, 0.6, 0.85, 0.99]) {
    const full = freshLook(all, () => r);
    assert.ok(isLook(full), 'all taken: still a valid look');
    assert.ok(!isSuperPair(full), 'never the SuperAgent\'s, even when every pair is taken');
    assert.ok(!isSuperPair(freshLook([], () => r)));
  }
});

test('a team built one agent at a time never repeats a head and colour, and spreads colours then heads', () => {
  let n = 0;
  const random = () => ((n++ * 0.6180339887) % 1);
  const team: AvatarLook[] = [];
  const free = AVATAR_HEADS.length * AVATAR_COLORS.length - 1; // all but the SuperAgent's Square in violet
  for (let i = 0; i < free; i++) team.push(freshLook(team, random));
  const pairs = new Set(team.map(l => `${AVATAR_HEAD[l.shape]}:${l.color}`));
  assert.equal(pairs.size, 215, 'all 12 x 18 heads and colours but the SuperAgent\'s are used before any repeats');
  assert.ok(team.every(l => !isSuperPair(l)));
  // The first eighteen agents each get their own colour, the first twelve their own head.
  assert.equal(new Set(team.slice(0, 18).map(l => l.color)).size, 18, 'fewest-used colour first');
  assert.equal(new Set(team.slice(0, 12).map(l => AVATAR_HEAD[l.shape])).size, 12, 'then fewest-used head');
  // The next agent still gets a valid look.
  assert.ok(isLook(freshLook(team, random)));
});

test('status maps to the face: calm, lively, attentive or tired; a finished agent is simply calm', () => {
  assert.equal(avatarMood('idle'), 'calm');
  assert.equal(avatarMood('done'), 'calm');
  assert.equal(avatarMood('working'), 'busy');
  assert.equal(avatarMood('waiting'), 'waiting');
  assert.equal(avatarMood('error'), 'down');
  assert.equal(avatarMood(undefined), 'calm');
});

test('agents get a look when made; a change is validated, and the SuperAgent keeps its own', async () => {
  const t = await startRust();
  try {
    const project = await t.api.addProject({ path: t.dir('app') });
    const ada = await t.api.createAgent({ name: 'Ada', engine: 'claude', projectId: project.id });
    const bo = await t.api.createAgent({ name: 'Bo', engine: 'claude', projectId: project.id });
    assert.ok(isLook(ada.avatar) && isLook(bo.avatar));
    assert.notEqual(`${ada.avatar!.shape}:${ada.avatar!.color}`, `${bo.avatar!.shape}:${bo.avatar!.color}`);
    const updated = await t.api.updateAgent(ada.id, { avatar: { shape: 'almond', color: 'coral', eyes: 'wide' } });
    assert.deepEqual(updated.avatar, { shape: 'almond', color: 'coral', eyes: 'wide' });
    // A client from before this set still sends the old names: stored under the new one.
    const legacy = await t.api.updateAgent(ada.id, { avatar: { shape: 'diamond', color: 'plum', eyes: 'wide' } as never });
    assert.deepEqual(legacy.avatar, { shape: 'almond', color: 'plum', eyes: 'wide' });
    await assert.rejects(t.api.updateAgent(ada.id, { avatar: { shape: 'star', color: 'coral', eyes: 'wide' } as never }), (e: unknown) => e instanceof ContractHttpError && e.status === 400);
    await assert.rejects(t.api.updateAgent(ada.id, { avatar: { ...SUPER_LOOK, eyes: 'round' } }), (e: unknown) => e instanceof ContractHttpError && e.status === 400, 'no one else looks like the SuperAgent');
    await assert.rejects(t.api.updateAgent(ada.id, { avatar: { shape: 'block', color: 'teal', eyes: 'wide' } }), (e: unknown) => e instanceof ContractHttpError && e.status === 400, 'the Block is the SuperAgent\'s in any colour');
    await assert.rejects(t.api.updateAgent(ada.id, { avatar: { shape: 'bucket', color: 'violet', eyes: 'wide' } }), (e: unknown) => e instanceof ContractHttpError && e.status === 400, 'the Bucket draws its head: not in its violet');
    assert.deepEqual((await t.api.updateAgent(ada.id, { avatar: { shape: 'bucket', color: 'mint', eyes: 'wide' } })).avatar, { shape: 'bucket', color: 'mint', eyes: 'wide' }, 'a colour added with the bot heads is a look');
    // The violet Cloud was the SuperAgent's before ACH-43; it is an ordinary (if unoffered) look now.
    const cloud = await t.api.updateAgent(ada.id, { avatar: { shape: 'blob', color: 'violet', eyes: 'round' } as never });
    assert.deepEqual(cloud.avatar, { shape: 'cloud', color: 'violet', eyes: 'round' });
    const copycat = await t.api.createAgent({ name: 'Cy', engine: 'claude', projectId: project.id, avatar: SUPER_LOOK });
    assert.ok(isLook(copycat.avatar) && !isSuperPair(copycat.avatar!), 'a create asking for it gets a free look');
    const sup = await t.api.createSuper();
    assert.equal(sup.avatar, undefined);
    await assert.rejects(t.api.updateAgent(sup.id, { avatar: { shape: 'disc', color: 'teal', eyes: 'round' } }), (e: unknown) => e instanceof ContractHttpError && e.status === 400);
  } finally { await t.stop(); }
});

test('data saved by an older version loads: old shape names move over, colours stay, nothing is reassigned', async () => {
  let ids: string[] = [];
  // Seed the same old/absent looks before boot; native boot reads the actual on-disk state.
  const t = await startRust({ seed: (home, run) => {
    seedHome('2026-12-05')(home, run);
    const file = path.join(home, 'state.json');
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    state.agents = state.agents.slice(0, 3);
    ids = state.agents.map((a: { id: string }) => a.id);
    state.agents[0].avatar = { shape: 'pebble', color: 'green', eyes: 'tall' };
    state.agents[1].avatar = { shape: 'blob', color: 'teal', eyes: 'round' };
    delete state.agents[2].avatar;
    fs.writeFileSync(file, JSON.stringify(state));
  } });
  try {
    await assert.doesNotReject(t.api.state(), 'native boot accepts the older state');
    const [ada, bo, cy] = ids.map(id => ({ id }));
    const agents = (await t.api.state()).agents as { id: string; avatar?: AvatarLook }[];
    const after = (id: string) => agents.find(a => a.id === id)!.avatar;
    assert.deepEqual(after(ada.id), { shape: 'bean', color: 'green', eyes: 'tall' });
    assert.deepEqual(after(bo.id), { shape: 'cloud', color: 'teal', eyes: 'round' }, 'an old Cloud stays a Cloud in its own colour');
    assert.ok(isLook(after(cy.id)), 'an agent from before avatars gets a look');
    assert.ok(!isSuperPair(after(cy.id)!));
    assert.notEqual(`${after(cy.id)!.shape}:${after(cy.id)!.color}`, 'bean:green', 'and not one a migrated agent has');
  } finally { await t.stop(); }
});

test('agents from before avatars get distinct looks once, colours spread out; migrated looks count as taken', () => {
  const agents = [
    { id: 'super', role: 'super' },
    { id: 'kept', role: 'dev', avatar: { shape: 'disc', color: 'orange', eyes: 'round' } },
    { id: 'old', role: 'dev', avatar: { shape: 'pebble', color: 'teal', eyes: 'round' } },
    { id: 'fen', role: 'dev' }, { id: 'rhea', role: 'reviewer' }, { id: 'bo', role: 'dev' },
  ];
  let n = 0;
  const looks = assignLooks(agents, () => ((n++ * 0.37) % 1));
  assert.deepEqual([...looks.keys()], ['fen', 'rhea', 'bo'], 'the SuperAgent and agents with a look, old name or new, are left alone');
  assert.ok([...looks.values()].every(isLook));
  assert.equal(new Set([...[...looks.values()].map(l => l.color), 'orange', 'teal']).size, 5, 'five agents, five colours');
});

// ---- drawing ----

/** The outline as a polygon: the path's M, L, C and Z commands, curves flattened. */
function outline(d: string): [number, number][] {
  const points: [number, number][] = [];
  let at: [number, number] = [0, 0];
  for (const [, command, args] of d.matchAll(/([MLCZ])([^MLCZ]*)/g)) {
    const n = args.trim().split(/[\s,]+/).filter(Boolean).map(Number);
    if (command === 'M' || command === 'L') { at = [n[0], n[1]]; points.push(at); }
    if (command === 'C') {
      const [x1, y1, x2, y2, x, y] = n;
      for (let i = 1; i <= 12; i++) {
        const t = i / 12, u = 1 - t;
        points.push([u * u * u * at[0] + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x, u * u * u * at[1] + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y]);
      }
      at = [x, y];
    }
  }
  return points;
}

function inside(polygon: [number, number][], [px, py]: [number, number]): boolean {
  let hit = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = polygon[i], [xj, yj] = polygon[j];
    if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) hit = !hit;
  }
  return hit;
}

// The mark: the flat Block style the app's own marks keep (the logo, the tray, the notification icon).
const mark = { mark: true };

test('a mark is flat: one solid body and two pill eyes, no shading, strokes or mouth, bigger pills when small', () => {
  const kinds = (parts: { kind: string }[]) => parts.map(p => p.kind);
  const look = { shape: 'disc', color: 'teal', eyes: 'round' } as const;
  for (const eyes of AVATAR_EYES) for (const mood of ['calm', 'busy', 'waiting', 'down'] as const) {
    assert.deepEqual(kinds(avatarParts({ ...look, eyes }, mood, false, mark)), ['body', 'eye', 'eye'], 'every mood keeps the pills; none draws anything else');
  }
  const body = avatarParts(look, 'calm', false, mark)[0] as { fill: string };
  assert.equal(body.fill, AVATAR_FILL.teal, 'one solid colour');
  const eye = avatarParts(look, 'calm', false, mark)[1] as { w: number; h: number };
  assert.ok(eye.h > eye.w * 2, 'tall narrow pills');
  assert.equal(eye.w, AVATAR_PILL.w);
  const small = avatarParts(look, 'calm', true, mark)[1] as { w: number; h: number };
  assert.ok(small.h >= eye.h * 1.3 && small.w >= eye.w * 1.3, 'bigger pills at 14 to 16px');
  assert.equal(isSmallAvatar(16), true);
  assert.equal(isSmallAvatar(18), false);
  for (const shape of AVATAR_SHAPES) for (const size of [16, 40]) {
    const svg = avatarMarkup({ shape, color: 'plum', eyes: 'round' }, 'calm', size, { still: true, mark: true });
    assert.doesNotMatch(svg, /Gradient|filter|opacity|stroke|shadow/i, 'no gradients, strokes, shadows or highlights');
    assert.equal(svg.match(/<path /g)?.length, 1, 'one body');
    assert.equal(svg.match(/<rect /g)?.length, 2, 'two eyes');
    assert.equal(svg.match(/fill="#[0-9a-f]{6}"/g)?.length, 3, 'one fill for the body, the ink for each eye');
  }
  assert.match(avatarMarkup(look, 'down', 40, { still: true, mark: true }), /height="1\.79"/, 'tired pills flatten to dashes in a still frame (6.4 x 0.28)');
  for (const d of Object.values(AVATAR_PATH)) assert.match(d, /^M[\d. ]+(?:[CL][\d. -]+)+Z$/, 'plain move, line and curve commands on the 32 grid');
});

test('every body fills its 32 box without leaving it, and the eyes turn with the body', () => {
  for (const shape of AVATAR_SHAPES) {
    const points = outline(AVATAR_PATH[shape]);
    const xs = points.map(p => p[0]), ys = points.map(p => p[1]);
    assert.ok(Math.min(...xs) >= 0.5 && Math.max(...xs) <= 31.5 && Math.min(...ys) >= 0.5 && Math.max(...ys) <= 31.5, `${shape} stays inside the box`);
    assert.ok(Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)) >= 24, `${shape} is big enough to read at 16px`);
    const turn = avatarEyeTurn({ shape, color: 'teal', eyes: 'round' });
    assert.equal(turn.deg, AVATAR_TILT[shape] + (shape === 'block' ? 4 : 8), 'eyes lean 8 degrees past the body (4 for the upright Block)');
    assert.deepEqual([turn.x, turn.y], [AVATAR_EYE_AT[shape].x, AVATAR_EYE_AT[shape].y]);
  }
});

test('the eyes sit inside the body for every shape, gaze and size', () => {
  for (const shape of AVATAR_SHAPES) {
    const polygon = outline(AVATAR_PATH[shape]);
    for (const eyes of AVATAR_EYES) for (const small of [false, true]) {
      const look = { shape, color: 'teal', eyes } as const;
      const turn = avatarEyeTurn(look);
      const a = (turn.deg * Math.PI) / 180;
      for (const part of avatarParts(look, 'calm', small, mark)) {
        if (part.kind !== 'eye') continue;
        // The pill's four corners and its two ends, turned as the app turns them.
        const corners: [number, number][] = [[part.x, part.y], [part.x + part.w, part.y], [part.x, part.y + part.h], [part.x + part.w, part.y + part.h], [part.x + part.w / 2, part.y], [part.x + part.w / 2, part.y + part.h]];
        for (const [x, y] of corners) {
          const dx = x - turn.x, dy = y - turn.y;
          const point: [number, number] = [turn.x + dx * Math.cos(a) - dy * Math.sin(a), turn.y + dx * Math.sin(a) + dy * Math.cos(a)];
          assert.ok(inside(polygon, point), `${shape}, eyes ${eyes}, ${small ? 'small' : 'large'}: an eye leaves the body at ${point.map(v => v.toFixed(1))}`);
        }
      }
    }
  }
});

test('the gallery (every head, colour and mood, and the mark) matches tests/fixtures/avatar-gallery.svg', async () => {
  const fs = await import('node:fs');
  const file = new URL('./fixtures/avatar-gallery.svg', import.meta.url);
  const svg = avatarGallery();
  // Regenerate on purpose with UPDATE_AVATAR_GALLERY=1; otherwise a change to the set must be seen.
  if (process.env.UPDATE_AVATAR_GALLERY === '1' || !fs.existsSync(file)) fs.writeFileSync(file, svg);
  assert.equal(svg, fs.readFileSync(file, 'utf8'));
  assert.equal((svg.match(/<svg /g)?.length ?? 0) - 1, 2 * (12 * (6 + 3) + 18 + 4 * 2 + 1), 'both panels: every head at 6 sizes and in 3 more colours, 18 colours, 4 moods at 40 and 16 px, the mark');
});

test('the SuperAgent\'s mark is the ink Block (ACH-43, ACH-D60): text-colour body, page-colour eyes, a 4 degree eye lean', () => {
  const parts = avatarParts(SUPER_LOOK, 'calm', false, mark);
  assert.deepEqual(parts.map(p => p.kind), ['body', 'eye', 'eye']);
  assert.equal(parts[0].fill, AVATAR_LEAD_INK.body, 'the body in the theme\'s text colour');
  assert.equal(AVATAR_LEAD_INK.body, 'var(--color-content)');
  assert.equal(AVATAR_LEAD_INK.eye, 'var(--color-background-base)');
  for (const p of parts.slice(1)) assert.equal(p.fill, AVATAR_LEAD_INK.eye, 'the eyes in the page colour');
  assert.ok(Object.values(AVATAR_FILL).every(fill => !parts.some(p => p.fill === fill)), 'none of the team\'s colours');
  assert.equal(avatarEyeTurn(SUPER_LOOK).deg, 4, 'upright body, eyes leaning 4 degrees');
  // Every agent keeps its colour and near-black eyes.
  const agent = avatarParts({ shape: 'disc', color: 'teal', eyes: 'round' }, 'calm', false, mark);
  assert.deepEqual(agent.map(p => p.fill), [AVATAR_FILL.teal, AVATAR_INK, AVATAR_INK]);
  // Small sizes still get the bigger pills; the moods only move them (styles.css).
  const small = avatarParts(SUPER_LOOK, 'calm', true, mark)[1] as { w: number };
  assert.ok(small.w > AVATAR_PILL.w * 1.3);
  // Outside the app (the notification icon) the ink is plain colours: dark on light unless told.
  const plain = avatarMarkup(SUPER_LOOK, 'calm', 64, { still: true, mark: true });
  assert.doesNotMatch(plain, /var\(/);
  assert.match(plain, new RegExp(`<path d="${AVATAR_PATH.block}" fill="${LEAD_INK_LIGHT.body}"`));
  assert.equal(plain.match(new RegExp(`fill="${LEAD_INK_LIGHT.eye}"`, 'g'))?.length, 2);
  assert.match(avatarMarkup(SUPER_LOOK, 'calm', 64, { still: true, ink: LEAD_INK_DARK, mark: true }), new RegExp(`fill="${LEAD_INK_DARK.body}"`));
  // The SuperAgent's look: the Block in any colour, and its head (the Square, which the Bucket draws too) in its violet.
  assert.ok(isSuperPair({ shape: 'block', color: 'teal' }) && isSuperPair({ shape: 'bucket', color: 'violet' }));
  assert.ok(!isSuperPair({ shape: 'bucket', color: 'teal' }) && !isSuperPair({ shape: 'cloud', color: 'violet' }), 'the Cloud was the SuperAgent\'s before ACH-43; it draws its own head now');
});
