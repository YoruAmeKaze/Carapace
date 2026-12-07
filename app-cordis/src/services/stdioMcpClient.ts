import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import type { McpClientStatus, McpTool, McpToolCallRequest, McpToolCallResult, StdioMcpClient, StdioMcpServerConfig } from '../types/stdio-mcp.js'

export class ManagedStdioMcpClient implements StdioMcpClient {
  status: McpClientStatus = 'idle'
  private client?: Client
  private transport?: StdioClientTransport
  private timer?: NodeJS.Timeout
  private retryTimer?: NodeJS.Timeout
  private attempts = 0
  private failures = 0
  private stopping = false
  private generation = 0
  private queue: Promise<unknown> = Promise.resolve()
  constructor(readonly serverName: string, private config: StdioMcpServerConfig) {}

  async start(): Promise<void> {
    if (this.status === 'ready' || this.status === 'starting') return
    this.stopping = false
    this.status = 'starting'
    const generation = ++this.generation
    const transport = new StdioClientTransport({ command: this.config.command, args: this.config.args, cwd: this.config.cwd, env: { ...getDefaultEnvironment(), ...this.config.env }, stderr: 'pipe' })
    transport.stderr?.on('data', () => {})
    const client = new Client({ name: 'carapace-stdio-client', version: '0.1.0' })
    this.client = client
    this.transport = transport
    client.onclose = () => { if (this.generation === generation && !this.stopping && this.status === 'ready') this.disconnected() }
    client.onerror = () => {}
    let timeout: NodeJS.Timeout | undefined
    try {
      await Promise.race([
        client.connect(transport),
        new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('MCP_START_TIMEOUT')), this.config.startupTimeoutMs ?? 10_000) }),
      ])
      if (this.stopping || this.generation !== generation) { await client.close(); return }
      this.status = 'ready'
      this.failures = 0
      const interval = this.config.heartbeatIntervalMs ?? 30_000
      if (interval > 0) this.timer = setInterval(() => { void this.heartbeat() }, interval)
    } catch (error) {
      if (this.generation === generation && !this.stopping) this.status = 'error'
      await transport.close().catch(() => {})
      throw error
    } finally { if (timeout) clearTimeout(timeout) }
  }
  private disconnected(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    this.status = 'error'
    if ((this.config.restartPolicy ?? 'on-crash') === 'never' || this.attempts >= 3) return
    const delay = 1000 * 2 ** this.attempts++
    this.retryTimer = setTimeout(() => { void this.start().catch(() => { if (!this.stopping) this.disconnected() }) }, delay)
  }
  private async heartbeat(): Promise<void> {
    if (await this.ping()) this.failures = 0
    else if (++this.failures >= 3 && this.status === 'ready') {
      ++this.generation
      await this.transport?.close().catch(() => {})
      if (!this.stopping) this.disconnected()
    }
  }
  async stop(): Promise<void> {
    this.stopping = true
    ++this.generation
    if (this.timer) clearInterval(this.timer)
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.status = 'stopped'
    await this.transport?.close().catch(() => {})
    this.client = undefined
    this.transport = undefined
  }
  async listTools(): Promise<McpTool[]> {
    if (this.status !== 'ready' || !this.client) throw new Error('MCP_NOT_READY')
    return (await this.client.listTools({}, { timeout: 30_000 })).tools
  }
  async ping(): Promise<boolean> {
    if (this.status !== 'ready' || !this.client) return false
    try { await this.client.ping({ timeout: 5000 }); return true } catch { return false }
  }
  async callTool(request: McpToolCallRequest): Promise<McpToolCallResult> {
    const run = async (): Promise<McpToolCallResult> => {
      if (this.status !== 'ready' || !this.client) return { ok: false, error: { code: 'MCP_NOT_READY', message: 'MCP server is not ready' } }
      try {
        const result = await this.client.callTool(request, undefined, { timeout: 180_000 })
        const content = Array.isArray(result.content) ? result.content as Array<{ type: string; text?: string; [key: string]: unknown }> : []
        if (result.isError) return { ok: false, error: { code: 'TOOL_ERROR', message: content.find(item => item.type === 'text')?.text ?? 'Tool failed' } }
        return { ok: true, content }
      } catch (error) {
        const message = error instanceof Error ? error.message : 'MCP call failed'
        return { ok: false, error: { code: /timed? out/i.test(message) ? 'TIMEOUT' : 'MCP_ERROR', message } }
      }
    }
    const next = this.queue.then(run, run)
    this.queue = next.then(() => undefined, () => undefined)
    return next
  }
}
