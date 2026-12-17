import { nativeCases } from './fixtures/r14-reference/native560.ts';

// ACH-257 (R2): soul.md, memory.md, user.md and the notes and decisions are parsed once per version on
// disk, with edits by hand or by another process seen. ACH-560: these cases run as Rust tests, ACH-570's
// file cache (rust/podcode-core/src/file_cache_tests.rs) and the home, profile and refs readers.

nativeCases('fileCache');
