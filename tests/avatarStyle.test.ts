import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { AVATAR_FILL, AVATAR_INK, AVATAR_LEAD_INK, avatarParts, SUPER_LOOK, type AvatarLook } from '../shared/avatar.ts';
import { colourParts, inkParts, parseAvatarStyle } from '../web/avatarStylePreference.ts';

// Appearance > Avatars: Colour or Ink, every avatar following it, the SuperAgent included (ACH-46, ACH-D64).

test('the stored choice: Colour by default and for anything unknown, Ink only when chosen', () => {
  assert.equal(parseAvatarStyle(null), 'colour');
  assert.equal(parseAvatarStyle(''), 'colour');
  assert.equal(parseAvatarStyle('Ink'), 'colour');
  assert.equal(parseAvatarStyle('ink'), 'ink');
  assert.equal(parseAvatarStyle('colour'), 'colour');
});

test('ink draws an agent the way the SuperAgent is drawn: only the fills change, the head, its light and its face stay', () => {
  const look: AvatarLook = { shape: 'bean', color: 'coral', eyes: 'round' };
  const colour = avatarParts(look, 'calm', false);
  const ink = inkParts(colour);
  assert.equal(ink.length, colour.length);
  ink.forEach((part, i) => {
    const same = (p: typeof part) => ({ ...p, fill: '', ...(p.kind === 'lid' ? { ink: '' } : {}) });
    assert.deepEqual(same(part), same(colour[i]), 'same discs at the same opacities, same lids');
    assert.equal(part.fill, AVATAR_LEAD_INK.body, 'every disc in the text colour: the light shows in how strong each dot is');
    if (part.kind === 'lid') assert.equal(part.ink, AVATAR_LEAD_INK.body);
  });
  // The mark keeps the ink it had: the body in the text colour, the pills in the page colour.
  for (const small of [false, true]) {
    const marked = inkParts(avatarParts(look, 'calm', small, { mark: true }));
    for (const part of marked) assert.equal(part.fill, part.kind === 'body' ? AVATAR_LEAD_INK.body : AVATAR_LEAD_INK.eye);
  }
});

test('the SuperAgent follows the switch too: its head in violet in Colour, ink in Ink (ACH-D64); its mark stays ink', () => {
  const drawn = avatarParts(SUPER_LOOK, 'calm', false);
  const colour = colourParts(SUPER_LOOK, drawn);
  assert.equal(AVATAR_FILL.violet, '#a163ff', 'the vivid violet (ACH-D158)');
  for (const part of colour) {
    if (part.kind === 'dots') assert.equal(part.fill, part.layer === 'colour' ? AVATAR_FILL.violet : AVATAR_LEAD_INK.body, 'violet over the ink discs');
    if (part.kind === 'lid') assert.ok(part.fill === AVATAR_FILL.violet && part.ink === AVATAR_LEAD_INK.body);
  }
  assert.deepEqual(inkParts(drawn), drawn, 'Ink: drawn as avatarParts draws it, all ink');
  assert.ok(drawn.every(p => p.fill === AVATAR_LEAD_INK.body), 'drawn directly it is ink');
  const teammate: AvatarLook = { shape: 'bean', color: 'coral', eyes: 'round' };
  assert.deepEqual(colourParts(teammate, avatarParts(teammate, 'calm', true)), avatarParts(teammate, 'calm', true), 'a teammate in Colour is drawn as always');
  // The mark (the logo, the tray, the notification icon) in Colour: its violet body and the near-black pills.
  const mark = colourParts(SUPER_LOOK, avatarParts(SUPER_LOOK, 'calm', false, { mark: true }));
  assert.equal(mark[0].fill, AVATAR_FILL.violet);
  assert.ok(mark.slice(1).every(p => p.kind === 'eye' && p.fill === AVATAR_INK));
  assert.equal(avatarParts(SUPER_LOOK, 'calm', false, { mark: true })[0].fill, AVATAR_LEAD_INK.body, 'drawn directly it stays ink');
});

test('the switch sits in Appearance, kept like the theme; pickers keep colour; the Work graph keeps owner colours', () => {
  const read = (path: string) => fs.readFileSync(new URL(path, import.meta.url), 'utf8');
  const settings = read('../web/panes/SettingsPage.tsx');
  // Settings > Appearance: MonoCode's Segmented (ACH-D83).
  assert.match(settings, /<Segmented<AvatarStyle> label="Avatars" value=\{avatars\} onChange=\{setAvatarStyle\} options=\{\[\{ value: 'colour', label: 'Colour' \}, \{ value: 'ink', label: 'Ink' \}\]\}/);
  assert.match(read('../web/avatarStyle.ts'), /const KEY = 'podcode:avatars';/, 'stored in this browser, like the theme');
  const avatar = read('../web/ui/Avatar.tsx');
  assert.match(avatar, /const ink = useAvatarStyle\(\) === 'ink' && !colour;/);
  assert.match(read('../web/ui/BrandMark.tsx'), /<path d=\{SOLID\} fill="var\(--color-content\)" \/>/, 'the logo is ink in both modes (ACH-D161: its solid cells)');
  assert.match(avatar, /avatarParts\(look, mood, isSmallAvatar\(classSize\(className\)\)\);/, 'every avatar a bot head (the logo is shared/logo.ts, ACH-D161)');
  assert.doesNotMatch(avatar, /\bink\?: boolean|alwaysInk|mark: /, 'no ink prop and no mark: nothing draws the old Block through AvatarGlyph (ACH-125)');
  assert.match(avatar, /return ink \? inkParts\(drawn\) : colourParts\(look, drawn\);/, 'dots: ink or colour, as before');
  assert.match(avatar, /avatarParts\(look, mood, false, \{ solid: \{ tile, tone: ink \? 'ink' : 'colour' \} \}\)/, 'solid (ACH-126): its fills already in the tone, so the same switch');
  assert.match(read('../web/dialogs/AvatarPicker.tsx'), /<AvatarGlyph colour look=\{look\}/, 'where a colour is chosen, it shows');
  assert.match(read('../web/work/workPresentation.ts'), /AVATAR_FILL\[agentLook/, 'the Work graph still takes each owner\'s colour');
});
