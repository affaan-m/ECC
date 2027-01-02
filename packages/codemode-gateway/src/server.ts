import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool, ToolSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { executeInput, searchInput } from './contracts.js';
import type { Gateway } from './gateway.js';

function inputSchema(schema: z.ZodObject): Tool['inputSchema'] {
  const json = z.toJSONSchema(schema, { io: 'input' });
  return ToolSchema.shape.inputSchema.parse(json);
}

export const gatewayTools: Tool[] = [
  {
    name: 'search',
    description: 'Find tools by intent and optional domain or server. Returns ranked signatures and availability. Default limit 5.',
    inputSchema: inputSchema(searchInput)
  },
  {
    name: 'execute',
    description: 'Run a JavaScript async function body. Use await call("server.tool", { ... }) for available IDs listed in capabilities. Return JSON. No host or network access. Default 2000 ms, 8 calls, 4096 output bytes.',
    inputSchema: inputSchema(executeInput)
  }
];

export function createServer(gateway: Gateway) {
  const server = new Server({ name: 'ecc-codemode-gateway', version: '0.1.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: gatewayTools }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    const result = await gateway.invoke(params.name, params.arguments, signal);
    return {
      isError: !result.ok,
      structuredContent: result,
      content: [{ type: 'text', text: JSON.stringify(result) }]
    };
  });
  return server;
}
