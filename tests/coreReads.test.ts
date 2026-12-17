// ACH-560. TS host reads Rust state live and fails closed; legacy mounted Work bridge.
import { nativeCases } from './fixtures/r14-reference/native560.ts';

nativeCases('coreReads');
