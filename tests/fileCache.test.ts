import { nativeCases } from './fixtures/r14-reference/native560.ts';
import test from 'node:test';

// ACH-257 (R2) parsed soul.md, memory.md, user.md and the notes and decisions once per version on disk.
// ACH-560: the Rust readers read these files on every call, so hand edits and the app's own writes are
// seen at once; the native cases below check that. The parse-once cache itself is ACH-570.
test.todo('ACH-570: parse each file once per version on disk (inode, size and mtime, the racy window, forget, a value for a missing file, frozen results), so two prompts read soul.md, memory.md, user.md and the notes once');

nativeCases('fileCache');
