// ACH-512: tools.json is the reviewed, editable MCP contract, independent of any TS registrar.
import assert from 'node:assert/strict';
import fs from 'node:fs';

export const CATALOG = new URL('../tools.json', import.meta.url);
export const VARIANTS = {
  ordinary: { executive: false, eyes: false },
  eyes: { executive: false, eyes: true },
  executive: { executive: true, eyes: false },
  executiveEyes: { executive: true, eyes: true },
};

export function readCatalog(file = CATALOG) {
  const catalog = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(catalog), ['tools'], 'catalog must contain only tools');
  assert.ok(Array.isArray(catalog.tools) && catalog.tools.length, 'catalog tools must be nonempty');
  const names = new Set();
  for (const tool of catalog.tools) {
    assert.deepEqual(Object.keys(tool).sort(), ['name', 'description', 'inputSchema', 'annotations', 'execution', 'variants'].sort(), 'unsupported tool fields');
    assert.match(tool.name, /^[a-z][a-z0-9_]*$/, 'tool name');
    assert.ok(!names.has(tool.name), `duplicate tool: ${tool.name}`);
    names.add(tool.name);
    assert.equal(typeof tool.description, 'string', `${tool.name}: description`);
    assert.equal(tool.inputSchema?.type, 'object', `${tool.name}: schema root`);
    assert.equal(tool.inputSchema.$schema, 'http://json-schema.org/draft-07/schema#', `${tool.name}: schema draft`);
    assert.ok(tool.inputSchema.properties && typeof tool.inputSchema.properties === 'object' && !Array.isArray(tool.inputSchema.properties), `${tool.name}: schema properties`);
    assert.ok(tool.annotations === null || (typeof tool.annotations === 'object' && !Array.isArray(tool.annotations)), `${tool.name}: annotations`);
    assert.equal(tool.execution?.taskSupport, 'forbidden', `${tool.name}: task support`);
    assert.deepEqual(Object.keys(tool.variants).sort(), Object.keys(VARIANTS).sort(), `${tool.name}: all four variants required`);
    for (const variant of Object.keys(VARIANTS)) assert.equal(typeof tool.variants[variant], 'boolean', `${tool.name}: ${variant}`);
    assert.ok(Object.values(tool.variants).some(Boolean), `${tool.name}: tool is never registered`);
  }
  return catalog;
}

export const byName = (a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
export function catalogText(catalog) {
  return `${JSON.stringify({ tools: [...catalog.tools].sort(byName) }, null, 2)}\n`;
}

// Compare all fields the registrar published, not just tool names or counts.
export function wireTool(tool) {
  // MCP's omitted taskSupport means forbidden. rmcp 3.12 has no execution field in Tool;
  // compare that protocol default with the explicit catalog value without weakening other fields.
  return { name: tool.name, description: tool.description ?? null, inputSchema: tool.inputSchema,
    annotations: tool.annotations ?? null, execution: { taskSupport: 'forbidden', ...tool.execution } };
}
export function variantTools(catalog, variant) {
  assert.ok(Object.hasOwn(VARIANTS, variant), `unknown variant: ${variant}`);
  return catalog.tools.filter(tool => tool.variants[variant]).map(wireTool).sort(byName);
}
