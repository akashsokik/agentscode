// ACH-560. TS rollback adapter accepts disposable asset roots only behind its contract gate.
import { nativeCases } from './fixtures/r14-reference/native560.ts';

nativeCases('contractAssets');
