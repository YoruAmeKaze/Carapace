export interface StdioMcpServerConfig {
  command: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  startupTimeoutMs?: number
  heartbeatIntervalMs?: number
  restartPolicy?: 'never' | 'on-crash' | 'always'
}
export type StdioMcpServersConfig = Record<string, StdioMcpServerConfig>
export interface McpTool { name: string; description?: string; inputSchema: unknown }
export interface McpToolCallRequest { name: string; arguments?: Record<string, unknown> }
export type McpToolCallResult = { ok: true; content: Array<{ type: string; text?: string; [key: string]: unknown }> } | { ok: false; error: { code: string; message: string } }
export type McpClientStatus = 'idle' | 'starting' | 'ready' | 'error' | 'stopped'
export interface StdioMcpClient {
  readonly serverName: string
  readonly status: McpClientStatus
  start(): Promise<void>
  stop(): Promise<void>
  listTools(): Promise<McpTool[]>
  callTool(request: McpToolCallRequest): Promise<McpToolCallResult>
  ping(): Promise<boolean>
}
export interface StdioMcpClientManager {
  load(config: StdioMcpServersConfig): void
  startAll(): Promise<void>
  stopAll(): Promise<void>
  getClient(name: string): StdioMcpClient | undefined
  listClients(): Array<{ serverName: string; status: McpClientStatus }>
  listAllTools(): Promise<Array<McpTool & { serverName: string }>>
  callTool(name: string, request: McpToolCallRequest): Promise<McpToolCallResult>
}
