// ACH-560. TS write-ownership guard and detection of the Rust lock owner.
import { nativeCases } from './fixtures/r14-reference/native560.ts';

nativeCases('coreLock');
