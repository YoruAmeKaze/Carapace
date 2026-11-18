import { ManagedStdioMcpClient } from './stdioMcpClient.js'
import type { McpTool, McpToolCallRequest, McpToolCallResult, StdioMcpClient, StdioMcpClientManager, StdioMcpServersConfig } from '../types/stdio-mcp.js'

export class DefaultStdioMcpClientManager implements StdioMcpClientManager {
  private clients = new Map<string, StdioMcpClient>()
  load(config: StdioMcpServersConfig): void {
    if (this.clients.size) throw new Error('MCP configuration already loaded')
    for (const [name, server] of Object.entries(config)) {
      if (!server || typeof server.command !== 'string' || !server.command || (server.args && (!Array.isArray(server.args) || server.args.some(a => typeof a !== 'string')))) throw new Error(`Invalid MCP configuration: ${name}`)
      this.clients.set(name, new ManagedStdioMcpClient(name, server))
    }
  }
  async startAll(): Promise<void> { await Promise.allSettled([...this.clients.values()].map(client => client.start())) }
  async stopAll(): Promise<void> { await Promise.all([...this.clients.values()].map(client => client.stop())) }
  getClient(name: string): StdioMcpClient | undefined { return this.clients.get(name) }
  listClients() { return [...this.clients.values()].map(({ serverName, status }) => ({ serverName, status })) }
  async listAllTools(): Promise<Array<McpTool & { serverName: string }>> {
    const results = await Promise.allSettled([...this.clients.values()].filter(c => c.status === 'ready').map(async c => (await c.listTools()).map(tool => ({ ...tool, serverName: c.serverName }))))
    return results.flatMap(result => result.status === 'fulfilled' ? result.value : [])
  }
  async callTool(name: string, request: McpToolCallRequest): Promise<McpToolCallResult> {
    const client = this.clients.get(name)
    return client ? client.callTool(request) : { ok: false, error: { code: 'UNKNOWN_SERVER', message: 'Unknown MCP server' } }
  }
}
export function parseStdioMcpServersConfig(raw?: string): StdioMcpServersConfig {
  const parsed: unknown = JSON.parse(raw || '{}')
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid MCP configuration')
  return parsed as StdioMcpServersConfig
}
