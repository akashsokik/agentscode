// ACH-523: frozen independent TS recording; Rust replays every recorded case.
import test from 'node:test';
import { verifyGolden } from './fixtures/r14-reference/check.ts';

test("the mail texts golden table matches what the TypeScript functions produce (frozen reference)", () => verifyGolden('mailTexts.test.ts'));
