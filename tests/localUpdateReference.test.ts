// ACH-523: preserve the independently recorded local-update journal/row oracle.
import test from 'node:test';
import { verifyGolden } from './fixtures/r14-reference/check.ts';

test('the local-update reference stays byte-for-byte frozen', () => verifyGolden('localUpdateReference.test.ts'));
