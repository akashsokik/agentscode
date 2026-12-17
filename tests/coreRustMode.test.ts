// ACH-560. TS rollback Store must not write files owned by Rust; core=ts path remains explicit.
import { nativeCases } from './fixtures/r14-reference/native560.ts';

nativeCases('coreRustMode');
