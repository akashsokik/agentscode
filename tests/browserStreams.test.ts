// ACH-551: the ten host scenarios run in rust/podcode-core/src/r14_e3e_streams.rs.
// Pin the paired viewer's settings to the same boundaries used by those scenarios.
import assert from 'node:assert/strict';
import test from 'node:test';
import { STREAM, parseViewerMessage, streamSize } from '../shared/remoteBrowser.ts';

test('paired viewers use the host’s frame, fallback and reconnect limits', () => {
  assert.equal(STREAM.minAckMs, 66);
  assert.equal(STREAM.viewerBuffer, 256 * 1024);
  assert.equal(STREAM.fallbackMs, 2_000);
  assert.equal(STREAM.handBackMs, 60_000);
  assert.equal(STREAM.perTabPerDevice, 2);
  assert.equal(STREAM.perDevice, 4);
});

test('a driving pane sends CSS pixels even when its frame size is capped', () => {
  const pane = { t: 'size', w: 900, h: 700, dpr: 2 };
  const message = parseViewerMessage(JSON.stringify(pane));
  assert.ok(message?.t === 'size');
  assert.deepEqual(message, pane);
  assert.deepEqual(streamSize([message]), { maxWidth: 1600, maxHeight: 1200 });
});
