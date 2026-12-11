// ACH-518: force the native scratch target regardless of caller environment; no global env mutation.
export { startRust as startRustTooling } from '../../tests/contract/target.ts';
