// ACH-523: frozen independent TS recording; Rust replays every recorded case.
import test from 'node:test';
import { verifyGolden } from './fixtures/r14-reference/check.ts';

test("the browser streams trace matches what server/browserStreams.ts does (frozen reference)", () => verifyGolden('browserStreamsTrace.test.ts'));
