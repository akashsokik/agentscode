// ACH-549: the matching tool and prompt case lives in rust/podcode-core/src/core/r14_e5c_refs_tests.rs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { startRust } from './contract/target.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

await ensureRustTestBinaries();

test('codes are assigned on load to projects from before codes, and a seed file in the data folder is applied once', async () => {
  const t = await startRust({
    seed(dataDir, dir) {
      const refs = path.join(dataDir, 'projects');
      fs.mkdirSync(refs, { recursive: true });
      fs.writeFileSync(path.join(refs, 'codes.json'), JSON.stringify({ 'docs-site': 'DOC' }));
      const projects = ['acme-web-app', 'docs-site', 'lonely'].map((name, i) => {
        const folder = path.join(dir, name);
        fs.mkdirSync(folder, { recursive: true });
        return { id: `p${i}`, name, path: folder, createdAt: 0, exists: true, isGit: false };
      });
      fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify({ version: 1, agents: [], projects, settings: {}, messages: [], conversations: [] }));
      fs.writeFileSync(path.join(refs, 'seed.json'), JSON.stringify([
        { key: 'x', project: 'AWA', type: 'decision', title: 'Seeded', decision: 'Seeded once.', decided_by: 'You', date: '2026-11-09' },
      ]));
    },
  });
  try {
    const codes = async () => (await t.api.state()).projects.map((p: { code: string }) => p.code);
    const decisions = async () => (await t.api.call('GET', '/api/refs')).entries
      .filter((entry: { code: string; kind: string }) => entry.code === 'AWA' && entry.kind === 'D')
      .map((entry: { id: string }) => entry.id);
    assert.deepEqual(await codes(), ['AWA', 'DOC', 'LON']);
    assert.deepEqual(await decisions(), ['AWA-D1']);
    await t.idle();
    const saved = JSON.parse(fs.readFileSync(path.join(t.home, 'state.json'), 'utf8'));
    assert.deepEqual(saved.projects.map((p: { code: string }) => p.code), ['AWA', 'DOC', 'LON'], 'codes are persisted');
    await t.restart();
    assert.deepEqual(await codes(), ['AWA', 'DOC', 'LON'], 'codes are kept');
    assert.deepEqual(await decisions(), ['AWA-D1']);
  } finally {
    await t.stop();
  }
});
