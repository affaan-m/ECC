import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { encode } from 'gpt-tokenizer/encoding/cl100k_base';
import { benchmark, staticTools } from '../bench/benchmark.js';
import { gatewayTools } from '../src/index.js';

test('benchmark compares matching compact tools/list payloads and is byte reproducible', () => {
  const report = benchmark();
  assert.equal(JSON.stringify(report), JSON.stringify(benchmark()));
  assert.equal(report.encoding, 'cl100k_base');
  assert.equal(staticTools.length, 38);
  assert.equal(new Set(staticTools.map(spec => spec.name.split('.')[0])).size, 38);
  for (const [tools, budget] of [[staticTools, report.static], [gatewayTools, report.gateway]] as const) {
    const input = JSON.stringify({ tools });
    assert.equal(budget.tokens, encode(input).length);
    assert.equal(budget.bytes, Buffer.byteLength(input));
    assert.equal(budget.sha256, createHash('sha256').update(input).digest('hex'));
  }
  assert.equal(report.savedTokens, report.static.tokens - report.gateway.tokens);
  assert.ok(report.savedTokens > 0);
  assert.ok(report.firstSearch.tokens > 0);
});

test('benchmark uses pinned inputs and distinguishes the real directory from modeled schemas', () => {
  const report = benchmark();
  assert.equal(report.serverDirectory.servers, 38);
  assert.equal(report.firstSearch.payload, 'structuredContent');
  const config = JSON.parse(readFileSync(new URL('../../../../mcp-configs/mcp-servers.json', import.meta.url), 'utf8'));
  const names = Object.keys(config.mcpServers).sort();
  const directory = names.map(name => ({ name, description: config.mcpServers[name].description }));
  assert.equal(report.serverDirectory.tokens, encode(JSON.stringify(directory)).length);
  assert.equal(report.serverDirectory.sha256, createHash('sha256').update(JSON.stringify(directory)).digest('hex'));
  const expected = readFileSync(new URL('../../bench/baseline.json', import.meta.url), 'utf8');
  assert.equal(`${JSON.stringify(report, null, 2)}\n`, expected);
});
