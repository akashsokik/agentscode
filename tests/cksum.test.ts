import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

// ACH-527: all seven POSIX byte/CRC vectors now run in
// podcode-core::pushguard::tests::cksum_matches_posix_cksum.
test('the native push guard hashes its hook without a cksum child process', () => {
  const source = fs.readFileSync(new URL('../rust/podcode-core/src/pushguard.rs', import.meta.url), 'utf8');
  const checksum = source.slice(source.indexOf('pub fn cksum('), source.indexOf('fn shim_shell('));
  assert.match(checksum, /bytes\.iter\(\)\.fold/, 'the native checksum consumes bytes locally');
  assert.doesNotMatch(checksum, /Command|spawn|exec|\.output\(/, 'no child process in the checksum implementation');
});
