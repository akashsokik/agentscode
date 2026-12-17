// ACH-560. Direct images and upload ownership remain active. The full two-recipient repro is in ach553_attachments.rs.
import test from 'node:test';
import { nativeCases } from './fixtures/r14-reference/native560.ts';

nativeCases('attachments');
test.todo('ACH-558: channel uploads are copied to each mentioned agent and retained after channel removal');
