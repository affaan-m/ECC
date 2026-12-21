import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { encode } from 'gpt-tokenizer/encoding/cl100k_base';
import { z } from 'zod';
import { createDemoGateway, exampleSpecs, gatewayTools } from '../src/index.js';

// The checked-in config has no upstream tools/list snapshots. Model exactly one
// typed adapter per server using the same signatures the gateway can disclose.
export const staticTools: Tool[] = exampleSpecs.map(spec => ({
  name: spec.id,
  description: spec.description,
  inputSchema: {
    type: 'object',
    properties: Object.fromEntries(Object.entries(spec.input).map(([name, type]) => [name, { type }])),
    required: Object.keys(spec.input),
    additionalProperties: false
  }
}));

function measure(payload: unknown) {
  const input = JSON.stringify(payload);
  return {
    tokens: encode(input).length,
    bytes: Buffer.byteLength(input),
    sha256: createHash('sha256').update(input).digest('hex')
  };
}

// A separate, observed reference for the directory itself. Never tokenize
// launch commands, headers, environment settings, URLs or credential values.
function serverDirectory() {
  const url = new URL('../../../../mcp-configs/mcp-servers.json', import.meta.url);
  const config = z.object({
    mcpServers: z.record(z.string(), z.object({ description: z.string() }))
  }).parse(JSON.parse(readFileSync(url, 'utf8')));
  const directory = Object.keys(config.mcpServers).sort().map(name => ({
    name, description: config.mcpServers[name]?.description
  }));
  return { servers: directory.length, fields: ['name', 'description'], ...measure(directory) };
}

export function benchmark() {
  const manifest = new URL(import.meta.resolve('gpt-tokenizer/package.json'));
  const { version } = z.object({ version: z.string() }).parse(JSON.parse(readFileSync(manifest, 'utf8')));
  const gateway = createDemoGateway();
  const query = { intent: 'deduplicate', limit: 1 };
  const result = gateway.search(query);
  if (!result.ok || !result.matches[0]?.available) throw new Error('Unexpected benchmark catalog');
  const upfront = measure({ tools: staticTools });
  const surface = measure({ tools: gatewayTools });
  const savedTokens = upfront.tokens - surface.tokens;
  return {
    encoding: 'cl100k_base',
    tokenizer: `gpt-tokenizer@${version}`,
    serverDirectory: serverDirectory(),
    fixture: 'One illustrative typed tool per configured server. No live provider schemas.',
    static: { tools: staticTools.length, ...upfront },
    gateway: { tools: gatewayTools.length, ...surface },
    savedTokens,
    savedPercent: Number((100 * savedTokens / upfront.tokens).toFixed(2)),
    firstSearch: { query, payload: 'structuredContent', ...measure(result) }
  };
}
