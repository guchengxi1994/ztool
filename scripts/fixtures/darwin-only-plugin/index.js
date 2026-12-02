import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

const server = new McpServer({ name: 'darwin-demo', version: '0.1.0' });
server.tool('ping', 'macOS 平台演示工具', {}, async () => ({
  content: [{ type: 'text', text: 'pong from macOS' }],
}));
await server.connect(new StdioServerTransport());
