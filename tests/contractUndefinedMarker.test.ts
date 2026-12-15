import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { checkNoUndefinedMarker } from './contract/target.ts';

// ACH-550: every HTTP answer and socket frame a contract test reads is scanned for the Rust core's
// undefined marker, so a writer that lets it out fails whichever test reads that answer.

test('the contract harness refuses an answer that carries the core\'s undefined marker', () => {
  const rust = fs.readFileSync(new URL('../rust/podcode-core/src/js.rs', import.meta.url), 'utf8');
  assert.match(rust, /pub const UNDEFINED: &str = "\\u\{10FFFF\}\\u\{0\}undefined";/, 'the marker the scan looks for is the core\'s');
  const marker = '\u{10FFFF}\u0000undefined';
  // As serde writes it into JSON: the first character raw, the NUL escaped.
  const leaked = `{"messages":[{"id":"m1","replyTo":${JSON.stringify(marker)}}]}`;
  assert.throws(() => checkNoUndefinedMarker(leaked, 'GET /api/state'), /GET \/api\/state carries the core's undefined marker \(ACH-550\)/);
  assert.throws(() => checkNoUndefinedMarker(leaked.replace('\u{10FFFF}', '\\udbff\\udfff'), 'A socket frame'), /carries the core's undefined marker/);
  assert.doesNotThrow(() => checkNoUndefinedMarker(JSON.stringify({ text: '\u{10FFFF} is not the marker' }), 'GET /api/state'));
  assert.doesNotThrow(() => checkNoUndefinedMarker('{"messages":[{"id":"m1","text":"undefined is a word, and \\u0000 a character"}]}', 'GET /api/state'));
  assert.doesNotThrow(() => checkNoUndefinedMarker('', 'an empty answer'));
});
