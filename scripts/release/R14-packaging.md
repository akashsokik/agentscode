# R14 packaging integration (ACH-520)

`npm run dev:server` and `npm start` build and launch `podcode-core`. The launcher
sets the default port to 4320, preserves an explicit `PORT` and the caller's
environment, forwards termination, and propagates a failed child exit. Vite
continues to provide the development web app. Restart the native command after
changing Rust source.

The core reads `rust.json` itself. Explicit source rollback (`core=ts` or
`server=behind`) remains until R14-J and requires the retained TS sources. The
launcher never selects a TS fallback. The historical `contract:record` command
also remains an explicit TS reference operation until that retirement gate.

Desktop and test typechecks share `tsconfig.node.json`; desktop compilation no
longer includes the backend. `typecheck:rollback` checks the retained TS backend
explicitly. `tsconfig.tests.json` preserves all test checking while R14-E ports
or retires its remaining TS consumers. The test preload is the neutral preload
from ACH-517. MCP generation no longer needs that preload at all (ACH-512).

The desktop bundler rejects resolved modules under `server/`, even when imported
through a shared helper or from preload. The existing package guard still rejects
retired server output, standalone Node runtimes, and backend dependencies before
signing and during verification. The Rust pushguard tests cover embedding and
installing the merge-lock hook; packaging tests cover its standalone shipped copy.

No dependency versions or classifications change. Express and its types, the
Claude SDK, MCP SDK and node-pty still have retained tests or explicit rollback
consumers. Zod is also used by `shared/openui.ts`. Remove dependencies only after
R14-E/J remove those consumers, with the lockfile updated in the same change.

The local validation builds with `server/` absent, then packages and verifies a
macOS arm64 app with ad-hoc signatures and runs the native smoke check on a
scratch home. No Electron window is launched. Four-platform release validation
still waits for the ACH-479 push; a local package check is not that release run.
