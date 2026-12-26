'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const catalog = require('../../mcp-configs/mcp-servers.json');
const { filterMcpConfig } = require('../../scripts/lib/mcp-config');

test('the public SafeCLI preset sends no bundled credentials or local commands', () => {
  const { safecli } = catalog.mcpServers;
  assert.deepEqual(Object.keys(safecli).sort(), ['description', 'type', 'url']);
  assert.equal(safecli.type, 'http');
  assert.equal(safecli.url, 'https://safecli.org/mcp');
});

test('excluding SafeCLI removes its endpoint and preserves other server settings', () => {
  const { safecli, ...others } = catalog.mcpServers;
  const result = filterMcpConfig(catalog, 'safecli');
  assert.deepEqual(result.removed, ['safecli']);
  assert.deepEqual(result.config.mcpServers, others);
  assert.equal(catalog.mcpServers.safecli, safecli);
});
