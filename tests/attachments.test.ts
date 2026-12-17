// ACH-560, ACH-580. Direct images, upload ownership and the two-recipient channel case (ACH-558) run in ach553_attachments.rs.
import test from 'node:test';
import { nativeCases } from './fixtures/r14-reference/native560.ts';

nativeCases('attachments');
