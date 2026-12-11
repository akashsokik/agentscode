// ACH-522: frozen TS recording integrity; Rust replays the preserved cases (see manifest).
import test from 'node:test';
import { verifyGolden } from './fixtures/r14-reference/check.ts';

test('refsWriterOracle: the independently recorded fixture retains its reviewed bytes', () => {
  verifyGolden('refsWriterOracle.test.ts');
});
