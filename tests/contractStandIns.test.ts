// ACH-313: a run's bin/ links to the committed stand-ins (tests/contract/engine/bin, ACH-301), so a test
// that writes a stand-in of its own must replace the link, not write through it. replaceStandIn does;
// checkStandIns catches one that did not, puts the committed bytes back and fails. All in temp folders
// here: the real stand-ins are never touched.
import { tempDir } from './helpers.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { checkStandIns, replaceStandIn, snapshotStandIns } from './contract/target.ts';

const REFUSE = '#!/bin/sh\nexit 64\n';

/** A committed-stand-ins folder with a refusing gh, and a run whose bin/gh links to it. */
function linkedRun(): { stubs: string; run: string; snapshot: Map<string, Buffer> } {
  const stubs = tempDir('stand-ins');
  fs.writeFileSync(path.join(stubs, 'gh'), REFUSE, { mode: 0o755 });
  const run = tempDir('run');
  fs.mkdirSync(path.join(run, 'bin'));
  fs.symlinkSync(path.join(stubs, 'gh'), path.join(run, 'bin', 'gh'));
  return { stubs, run, snapshot: snapshotStandIns(stubs) };
}

test('a write through a run\'s link fails the check, which puts the committed stand-in back', () => {
  const { stubs, run, snapshot } = linkedRun();
  fs.writeFileSync(path.join(run, 'bin', 'gh'), '#!/bin/sh\necho fixture\n');
  assert.equal(fs.readFileSync(path.join(stubs, 'gh'), 'utf8'), '#!/bin/sh\necho fixture\n', 'the write went through the link');
  assert.throws(() => checkStandIns(stubs, snapshot), (err: Error) => /gh changed during a contract run/.test(err.message) && /replaceStandIn\(\)/.test(err.message));
  assert.equal(fs.readFileSync(path.join(stubs, 'gh'), 'utf8'), REFUSE);
  assert.doesNotThrow(() => checkStandIns(stubs, snapshot), 'put back: the next check passes');
});

test('replaceStandIn gives the run its own file and leaves the committed stand-in alone', () => {
  const { stubs, run, snapshot } = linkedRun();
  const file = replaceStandIn(run, 'gh', '#!/bin/sh\necho fixture\n');
  assert.equal(file, path.join(run, 'bin', 'gh'));
  assert.equal(fs.lstatSync(file).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(file, 'utf8'), '#!/bin/sh\necho fixture\n');
  assert.equal(fs.statSync(file).mode & 0o111, 0o111, 'executable');
  assert.equal(fs.readFileSync(path.join(stubs, 'gh'), 'utf8'), REFUSE);
  assert.doesNotThrow(() => checkStandIns(stubs, snapshot));
  // A second replacement replaces the run's file, not anything it came from.
  replaceStandIn(run, 'gh', '#!/bin/sh\necho again\n');
  assert.equal(fs.readFileSync(file, 'utf8'), '#!/bin/sh\necho again\n');
});

test('a committed stand-in that was removed is put back too', () => {
  const { stubs, snapshot } = linkedRun();
  fs.rmSync(path.join(stubs, 'gh'));
  assert.throws(() => checkStandIns(stubs, snapshot), /gh changed/);
  assert.equal(fs.readFileSync(path.join(stubs, 'gh'), 'utf8'), REFUSE);
  assert.equal(fs.statSync(path.join(stubs, 'gh')).mode & 0o111, 0o111);
});
