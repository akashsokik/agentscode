// ACH-518: shared scratch Rust target for capture and synthetic soak templates.
import path from 'node:path';
import { start, type StartOptions, type Target } from '../../tests/contract/target.ts';
export async function startRustTooling(options: StartOptions = {}): Promise<Target> {
  const overrides = {
    PODCODE_CONTRACT_TARGET: 'rust', PODCODE_CONTRACT_CORE: 'rust', PODCODE_CONTRACT_TS_SERVER: 'none',
    PODCODE_RUST_BIN: process.env.PODCODE_RUST_BIN || path.resolve(import.meta.dirname, '../../rust/target/release/podcode-core'),
  };
  const saved = Object.fromEntries(Object.keys(overrides).map(key => [key, process.env[key]]));
  Object.assign(process.env, overrides);
  try { return await start(options); }
  finally { for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value; }
}
