import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createDemoGateway } from './gateway.js';
import { createServer } from './server.js';

await createServer(createDemoGateway()).connect(new StdioServerTransport());
