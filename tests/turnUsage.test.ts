import assert from 'node:assert/strict';
import test from 'node:test';
import type { TurnUsage } from '../shared/types.ts';
import { cacheHitPercent, turnMetricsText, usageSince, usageTotal } from '../shared/turnUsage.ts';

// Provider results, resumed threads and new sessions are covered by Rust (turn-usage-ledger.json).
const usage = (inputTokens: number, outputTokens: number, cacheReadTokens = 0, cacheWriteTokens = 0): TurnUsage =>
  ({ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens });

test('the hover text reads as MonoCode shows it', () => {
  assert.deepEqual(
    turnMetricsText({ usage: usage(800, 400, 9100, 100), durationMs: 10_000, costUsd: 0.123 }),
    { headline: 'Cache hit 91% · Output 40 tok/s · Cost $0.12', detail: '800 input · 400 output · 9.1K cached · 100 cache write' },
  );
  // No cache traffic is a 0% hit, not a missing one; no duration means no speed.
  assert.deepEqual(turnMetricsText({ usage: usage(1500, 20) }), { headline: 'Cache hit 0%', detail: '1.5K input · 20 output' });
});

test('turns without a usage breakdown fall back to cost and tokens, or show nothing', () => {
  assert.deepEqual(turnMetricsText({ costUsd: 0.004, tokens: 12_345 }), { headline: 'Cost <$0.01', detail: '12K tokens' });
  assert.deepEqual(turnMetricsText({ tokens: 900 }), { headline: 'Turn tokens', detail: '900 tokens' });
  assert.equal(turnMetricsText({ durationMs: 5000 }), null);
  assert.equal(turnMetricsText({ usage: usage(0, 0) }), null);
  assert.equal(turnMetricsText(undefined), null);
});

test('the cache hit counts reads against the whole prompt; a running total can be differenced', () => {
  assert.equal(cacheHitPercent(usage(100, 5, 900)), 90);
  assert.equal(cacheHitPercent(usage(0, 5)), null);
  assert.equal(usageTotal(usage(1, 2, 3, 4)), 10);
  assert.deepEqual(usageSince(usage(300, 30, 3000), usage(100, 10, 1000)), usage(200, 20, 2000));
  assert.equal(usageSince(usage(50, 30, 3000), usage(100, 10, 1000)), null);
});
