// Shared headless MCP fixture. No manager, TS server, user home or provider credentials.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { VARIANTS, byName, variantTools, wireTool } from './catalog.mjs';

export function binaryPath() {
  const name = process.platform === 'win32' ? 'podcode-mcp.exe' : 'podcode-mcp';
  const candidates = process.env.PODCODE_MCP_BINARY ? [path.resolve(process.env.PODCODE_MCP_BINARY)]
    : ['release', 'debug'].map(profile => fileURLToPath(new URL(`../../target/${profile}/${name}`, import.meta.url)));
  const binary = candidates.find(file => fs.existsSync(file));
  assert.ok(binary, 'Build podcode-mcp first, or set PODCODE_MCP_BINARY to the binary under test.');
  return binary;
}

export function launchConfig(variant, endpoint, token) {
  const flags = VARIANTS[variant];
  assert.ok(flags, `unknown variant: ${variant}`);
  return { command: binaryPath(), args: [], env: { PODCODE_TOKEN: token, PODCODE_TOOLS_URL: endpoint,
    PODCODE_EXECUTIVE: flags.executive ? '1' : '0', PODCODE_EYES: flags.eyes ? '1' : '0' } };
}

export async function withClient(label, config, run) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-mcp-contract-'));
  const client = new Client({ name: label, version: '1' });
  const transport = new StdioClientTransport({ ...config, cwd: home,
    env: { HOME: home, USERPROFILE: home, ...config.env }, stderr: 'inherit' });
  try {
    await client.connect(transport);
    return await run(client);
  } finally {
    try { await client.close(); }
    finally { try { await transport.close(); } finally { fs.rmSync(home, { recursive: true, force: true }); } }
  }
}

export async function assertListing(client, catalog, variant) {
  const listing = await client.listTools();
  assert.equal(listing.nextCursor, undefined, 'the complete catalog fits one page');
  const actual = listing.tools.map(wireTool).sort(byName);
  const expected = variantTools(catalog, variant);
  assert.deepEqual(actual.map(tool => tool.name), expected.map(tool => tool.name), `${variant}: registrations differ`);
  for (const [index, tool] of expected.entries()) {
    assert.deepEqual(actual[index], tool, `${variant}/${tool.name}: live Rust metadata/schema differs`);
  }
}
