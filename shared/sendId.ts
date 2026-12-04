/**
 * A send's id, picked by the composer when Enter is pressed (ACH-228, ACH-D190). The server uses it
 * as the user entry's or the channel post's own id, so the message the composer shows at once and
 * the one the server writes are the same row, and a retried send is recognised and taken once.
 * Only a UUID is taken; anything else is ignored and the server picks the id itself.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function sendId(raw: unknown): string | undefined {
  return typeof raw === 'string' && UUID.test(raw) ? raw : undefined;
}
