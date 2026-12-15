import assert from 'node:assert/strict';
import test from 'node:test';
import { contextPercent, contextRatio, contextTooltip, dropContextWindow, formatTokens, mergeContextUsage, sameContextUsage } from '../shared/contextUsage.ts';

test('the tooltip reads as MonoCode shows it', () => {
  assert.deepEqual(contextTooltip({ used: 176_000, window: 256_000 }), { headline: '69% context used', detail: '176K / 256K tokens' });
  assert.deepEqual(contextTooltip({ used: 980 }), { headline: 'Context used', detail: '980 tokens' });
  assert.equal(formatTokens(1500), '1.5K');
  assert.equal(formatTokens(1_000_000), '1M');
});

test('an unknown window gives no ratio, and a full one is capped', () => {
  assert.equal(contextRatio(undefined), null);
  assert.equal(contextRatio({ used: 5000 }), null);
  assert.equal(contextRatio({ used: 5000, window: 0 }), null);
  assert.equal(contextRatio({ used: 300_000, window: 200_000 }), 1);
  assert.equal(contextPercent({ used: 150_000, window: 200_000 }), 75);
});

test('a reading without a window keeps the last one; a model change drops only the window', () => {
  const first = mergeContextUsage(undefined, { used: 40_000 });
  assert.deepEqual(first, { used: 40_000 });
  const withWindow = mergeContextUsage(first, { window: 200_000 });
  assert.deepEqual(withWindow, { used: 40_000, window: 200_000 });
  assert.deepEqual(mergeContextUsage(withWindow, { used: 52_000 }), { used: 52_000, window: 200_000 });
  assert.deepEqual(dropContextWindow(withWindow), { used: 40_000 });
  assert.equal(dropContextWindow(undefined), undefined);
  assert.ok(sameContextUsage(withWindow, { used: 40_000, window: 200_000 }));
  assert.ok(!sameContextUsage(withWindow, first));
});

// ACH-543: Claude vectors and manager context lifecycle are native r14_e3d tests.
