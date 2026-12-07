import type { Context } from '@deepseek-ai/cordis'
import { DefaultStdioMcpClientManager, parseStdioMcpServersConfig } from '../services/stdioMcpClientManager.js'

export function stdioMcpPlugin(ctx: Context) {
  if (process.env.CARAPACE_STDIO_MCP_ENABLED !== '1') return
  const manager = new DefaultStdioMcpClientManager()
  manager.load(parseStdioMcpServersConfig(process.env.CARAPACE_STDIO_MCP_SERVERS))
  ctx.provide('stdioMcp', manager)
  void manager.startAll().then(() => ctx.logger.info('[stdio-mcp] servers: %s', JSON.stringify(manager.listClients())))
  return () => manager.stopAll()
}
