import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { gatewayTools } from '../src/index.js';

test('MCP stdio negotiates, lists exactly two tools, searches and executes locally', async t => {
  const client = new Client({ name: 'offline-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../src/stdio.js', import.meta.url))]
  });
  t.after(() => client.close());
  await client.connect(transport);
  const list = await client.listTools();
  assert.deepEqual(list.tools.map(tool => tool.name), ['search', 'execute']);
  assert.deepEqual(list.tools, gatewayTools);
  assert.doesNotMatch(JSON.stringify(list), /github\.search_issues|filesystem|inputSchema.*token-optimizer/);
  const call = async (name: string, args: Record<string, unknown>, isError: boolean) => {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, isError);
    assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify(result.structuredContent) }]);
    return result.structuredContent;
  };
  const found = await call('search', { intent: 'deduplicate', limit: 1 }, false);
  assert.match(JSON.stringify(found), /token-optimizer.deduplicate/);
  const code = 'return await call("token-optimizer.deduplicate", { text: "one\\ntwo\\none" })';
  const result = await call('execute', { code, capabilities: ['token-optimizer.deduplicate'] }, false);
  assert.deepEqual(result, {
    ok: true, value: { text: 'one\ntwo', removed: 1 }, truncated: false,
    trace: [{ step: 1, tool: 'token-optimizer.deduplicate', status: 'ok' }]
  });
  assert.match(JSON.stringify(await call('execute', { code, capabilities: [] }, true)), /CAPABILITY_DENIED/);
  assert.match(JSON.stringify(await call('execute', { code }, true)), /INVALID_REQUEST/);
  assert.match(JSON.stringify(await call('search', { intent: 'docs', extra: true }, true)), /INVALID_REQUEST/);
  assert.match(JSON.stringify(await call('register', {}, true)), /UNKNOWN_TOOL/);
});
