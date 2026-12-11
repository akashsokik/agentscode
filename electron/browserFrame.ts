/**
 * A frame as one binary message on the socket transport: a 4-byte length, a JSON header naming the
 * tab, then the JPEG.
 */
export function packFrame(tabId: string, bytes: Uint8Array): Buffer {
  const header = Buffer.from(JSON.stringify({ tabId }), 'utf8');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(header.length);
  return Buffer.concat([length, header, bytes]);
}

export function unpackFrame(buf: Buffer): { tabId: string; bytes: Buffer } | null {
  if (buf.length < 4) return null;
  const length = buf.readUInt32BE(0);
  if (length > 1024 || buf.length < 4 + length) return null;
  try {
    const header = JSON.parse(buf.subarray(4, 4 + length).toString('utf8')) as { tabId?: unknown };
    return typeof header.tabId === 'string' ? { tabId: header.tabId, bytes: buf.subarray(4 + length) } : null;
  } catch {
    return null;
  }
}
