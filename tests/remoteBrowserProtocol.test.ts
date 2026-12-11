import assert from 'node:assert/strict';
import test from 'node:test';
import { blockedRemoteKey, frameToCss, jpegSize, MODS, parseViewerMessage, remoteKeyEvent, STREAM, streamSize } from '../shared/remoteBrowser.ts';
import { packFrame, unpackFrame } from '../electron/browserFrame.ts';

// ACH-96 S9.2: what a viewer may send a Mac's agent tab, checked on that Mac (section 4, rules 5
// and 7), and how frames, sizes and positions are worked out (section 6, section 7's conditions).

const parse = (m: unknown) => parseViewerMessage(JSON.stringify(m));

test('a viewer\'s messages are checked field by field; anything else is dropped', () => {
  assert.deepEqual(parse({ t: 'take-over' }), { t: 'take-over' });
  assert.deepEqual(parse({ t: 'hand-back', extra: 1 }), { t: 'hand-back' }, 'extra fields never pass on');
  assert.deepEqual(parse({ t: 'size', w: 800, h: 600, dpr: 2 }), { t: 'size', w: 800, h: 600, dpr: 2 });
  assert.deepEqual(parse({ t: 'mouse', kind: 'down', x: 10, y: 20, button: 'left', clicks: 1, mods: 0 }), { t: 'mouse', kind: 'down', x: 10, y: 20, button: 'left', clicks: 1, mods: 0 });
  assert.equal(parse({ t: 'mouse', kind: 'down', x: 10, y: 20, button: 'back' })?.t, 'mouse', 'an unknown button is no button');
  assert.deepEqual(parse({ t: 'wheel', x: 1, y: 2, dx: 0, dy: -120 }), { t: 'wheel', x: 1, y: 2, dx: 0, dy: -120 });
  assert.deepEqual(parse({ t: 'key', kind: 'down', key: 'a', code: 'KeyA', mods: MODS.shift }), { t: 'key', kind: 'down', key: 'a', code: 'KeyA', mods: MODS.shift });
  assert.deepEqual(parse({ t: 'text', text: 'hello' }), { t: 'text', text: 'hello' });
  assert.deepEqual(parse({ t: 'nav', op: 'navigate', url: 'example.com' }), { t: 'nav', op: 'navigate', url: 'example.com' });
  assert.deepEqual(parse({ t: 'nav', op: 'back', url: 'x' }), { t: 'nav', op: 'back' });

  for (const bad of [
    null, [], 'take-over', { t: 'eval', expression: '1' }, { t: 'devtools' }, { t: 'external' }, { t: 'app_screenshot' },
    { t: 'mouse', kind: 'drag', x: 1, y: 1 }, { t: 'mouse', kind: 'move', x: -1, y: 1 }, { t: 'mouse', kind: 'move', x: Infinity, y: 1 },
    { t: 'mouse', kind: 'down', x: 1, y: 1, clicks: 9 }, { t: 'wheel', x: 1, y: 1, dx: 'a', dy: 0 },
    { t: 'key', kind: 'press', key: 'a', code: 'KeyA' }, { t: 'key', kind: 'down', key: '', code: 'KeyA' }, { t: 'key', kind: 'down', key: 'a', code: 'Key A' },
    { t: 'text', text: '' }, { t: 'text', text: 'x'.repeat(STREAM.textChars + 1) },
    { t: 'nav', op: 'navigate' }, { t: 'nav', op: 'navigate', url: '  ' }, { t: 'nav', op: 'open-external' },
    { t: 'size', w: 0, h: 600, dpr: 2 }, { t: 'size', w: 800, h: 600, dpr: 100 },
  ]) assert.equal(parse(bad), null, JSON.stringify(bad)?.slice(0, 60));
  assert.equal(parseViewerMessage('{not json'), null);
  assert.equal(parse({ t: 'text', text: 'x'.repeat(STREAM.textChars) })?.t, 'text', '2,000 characters is the most');
  assert.equal(parseViewerMessage(JSON.stringify({ t: 'take-over', pad: 'x'.repeat(STREAM.inputBytes) })), null, 'over 4 KB');
  assert.equal(parse({ t: 'text', text: '\u20ac'.repeat(STREAM.textChars) }), null, '4 KB counts bytes, not characters');
});

test('keys that reach the host app, not the page, never go: Cmd anything, and Ctrl app shortcuts and the clipboard', () => {
  for (const [code, mods] of [['KeyQ', MODS.meta], ['KeyW', MODS.meta], ['KeyA', MODS.meta], ['KeyV', MODS.ctrl], ['KeyC', MODS.ctrl], ['KeyX', MODS.ctrl], ['Tab', MODS.ctrl], ['Backquote', MODS.ctrl], ['Digit1', MODS.ctrl], ['KeyR', MODS.ctrl | MODS.shift]] as const) {
    assert.equal(blockedRemoteKey('x', code, mods), true, `${code} ${mods}`);
    assert.equal(parse({ t: 'key', kind: 'down', key: 'x', code, mods }), null, `${code} ${mods} is dropped`);
  }
  for (const [code, mods] of [['KeyA', 0], ['KeyA', MODS.shift], ['KeyA', MODS.ctrl], ['Tab', 0], ['Enter', 0], ['ArrowLeft', MODS.alt]] as const) {
    assert.equal(blockedRemoteKey('x', code, mods), false, `${code} ${mods}`);
  }
});

test('a key as CDP takes it: printable keys type, others are raw, and nothing names an editor command', () => {
  assert.deepEqual(remoteKeyEvent({ t: 'key', kind: 'down', key: 'a', code: 'KeyA', mods: 0 }), { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 0, text: 'a', unmodifiedText: 'a' });
  assert.deepEqual(remoteKeyEvent({ t: 'key', kind: 'down', key: 'Enter', code: 'Enter', mods: 0 }), { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 0, text: '\r', unmodifiedText: '\r' });
  assert.deepEqual(remoteKeyEvent({ t: 'key', kind: 'down', key: 'ArrowLeft', code: 'ArrowLeft', mods: 0 }), { type: 'rawKeyDown', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37, modifiers: 0 });
  assert.deepEqual(remoteKeyEvent({ t: 'key', kind: 'down', key: 'a', code: 'KeyA', mods: MODS.ctrl }), { type: 'rawKeyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: MODS.ctrl });
  assert.deepEqual(remoteKeyEvent({ t: 'key', kind: 'up', key: '7', code: 'Digit7', mods: 0 }), { type: 'keyUp', key: '7', code: 'Digit7', windowsVirtualKeyCode: 55, modifiers: 0 });
  assert.equal('commands' in remoteKeyEvent({ t: 'key', kind: 'down', key: 'v', code: 'KeyV', mods: 0 }), false);
});

test('positions: frame pixels map to the page\'s CSS pixels and stay inside it', () => {
  const frame = { width: 1600, height: 1000, cssWidth: 1280, cssHeight: 800 };
  assert.deepEqual(frameToCss(800, 500, frame), { x: 640, y: 400 });
  assert.deepEqual(frameToCss(5000, 5000, frame), { x: 1279, y: 799 });
  assert.deepEqual(frameToCss(0, 0, frame), { x: 0, y: 0 });
});

test('frame size: the largest viewer\'s pane in device pixels, at most 1600x1200; 1280x800 before any', () => {
  assert.deepEqual(streamSize([]), { maxWidth: 1280, maxHeight: 800 });
  assert.deepEqual(streamSize([{ w: 600, h: 400, dpr: 1 }]), { maxWidth: 600, maxHeight: 400 });
  assert.deepEqual(streamSize([{ w: 1000, h: 700, dpr: 2 }]), { maxWidth: 1600, maxHeight: 1200 }, 'a Retina pane is capped');
  assert.deepEqual(streamSize([{ w: 600, h: 400, dpr: 1 }, { w: 500, h: 500, dpr: 1.5 }]), { maxWidth: 750, maxHeight: 750 });
});

test('a JPEG\'s size from its header; frames on the bridge socket pack and unpack', () => {
  const sof = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x03, 0x20, 0x05, 0x00, 0x03, 0x01, 0x22, 0x00];
  assert.deepEqual(jpegSize(Uint8Array.from(sof)), { width: 1280, height: 800 });
  assert.equal(jpegSize(Uint8Array.from([0x89, 0x50, 0x4e, 0x47])), null);
  const bytes = Buffer.from(sof);
  const packed = packFrame('b123', bytes);
  const back = unpackFrame(packed);
  assert.equal(back?.tabId, 'b123');
  assert.deepEqual(back?.bytes, bytes);
  assert.equal(unpackFrame(Buffer.from([0, 0, 0, 9, 1])), null);
  assert.equal(unpackFrame(Buffer.concat([Buffer.from([0, 0, 0, 3]), Buffer.from('{x}')])), null);
});
