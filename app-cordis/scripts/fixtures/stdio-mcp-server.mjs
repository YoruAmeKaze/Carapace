import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
const server = new McpServer({ name: 'fixture', version: '1.0.0' })
server.registerTool('test_echo', { inputSchema: { value: z.string() } }, async ({ value }) => ({ content: [{ type: 'text', text: value }] }))
server.registerTool('test_crash', { inputSchema: {} }, async () => { setTimeout(() => process.exit(1), 20); return { content: [{ type: 'text', text: 'exiting' }] } })
server.registerTool('campus_notices_fetch', { inputSchema: { limit: z.number().optional(), includeContent: z.boolean().optional() } }, async ({ includeContent }) => ({ content: [{ type: 'text', text: JSON.stringify({ sourceId: 'cqupt-jwc', fetchedAt: new Date().toISOString(), notices: [{ title: 'Example notice', url: 'https://jw.cqupt.edu.cn/info/1.htm', publishedAt: null, ...(includeContent ? { content: 'Example body', contentStatus: 'success' } : {}) }] }) }] }))
await server.connect(new StdioServerTransport())
