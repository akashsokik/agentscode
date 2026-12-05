// ACH-262: fixture paths are read only by an explicitly gated source contract target.
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { ASSET_ROOTS_ENV, takeContract } from '../server/contract.ts';

const source = '/work/server/index.ts';
const assets = { dist: path.resolve('/fixtures/dist'), public: path.resolve('/fixtures/public'), demos: path.resolve('/fixtures/demos') };
const enabled = { PODCODE_CONTRACT: '1', PODCODE_CONTRACT_KEY: 'a'.repeat(64) };

test('asset override is ignored and scrubbed outside gated source contract mode', () => {
  for (const [settings, where] of [
    [{}, { desktop: false, source }],
    [enabled, { desktop: true, source }],
    [enabled, { desktop: false, source: '/work/server/index.js' }],
    [enabled, { desktop: false, source: '/PodCode.app/Contents/server/index.ts' }],
    [enabled, { desktop: false, source: '/x/app.asar/server/index.ts' }],
  ] as const) {
    const env = { ...settings, [ASSET_ROOTS_ENV]: 'deliberately invalid JSON', KEEP: 'yes' };
    assert.equal(takeContract(env, where), null);
    assert.deepEqual(env, { KEEP: 'yes' });
  }
});

test('gated asset roots require all three absolute paths and never reach children', () => {
  const env = { ...enabled, [ASSET_ROOTS_ENV]: JSON.stringify(assets) };
  assert.deepEqual(takeContract(env, { desktop: false, source })?.assets, assets);
  assert.deepEqual(env, {});
  assert.equal(takeContract({ ...enabled }, { desktop: false, source })?.assets, undefined);
  for (const value of ['', 'null', '{}', JSON.stringify({ ...assets, dist: 'relative' }), JSON.stringify({ ...assets, public: 1 }), JSON.stringify({ ...assets, demos: '/bad\0path' })]) {
    const bad = { ...enabled, [ASSET_ROOTS_ENV]: value };
    assert.throws(() => takeContract(bad, { desktop: false, source }), /absolute dist, public and demos/);
    assert.deepEqual(bad, {});
  }
});
