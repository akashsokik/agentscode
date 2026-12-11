// ACH-523: frozen independent TS recording; Rust replays every recorded case.
import test from 'node:test';
import { verifyGolden } from './fixtures/r14-reference/check.ts';

test("the issues' updates feed, recorded for the Rust replay (frozen reference)", () => verifyGolden('issueFeedTrace.test.ts'));
