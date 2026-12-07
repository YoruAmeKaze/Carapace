import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { InfoAgent, InfoRecordStore, InfoResult } from '../agents/types.js'
import type { StdioMcpClientManager } from '../types/stdio-mcp.js'

type Notice = { title: string; url: string; publishedAt: string | null; content?: string | null; contentStatus?: 'success' | 'unavailable' }
type CampusData = { sourceId: 'cqupt-jwc'; fetchedAt: string; notices: Notice[] }

function parseData(value: unknown): CampusData {
  if (!value || typeof value !== 'object') throw new Error('BAD_OUTPUT')
  const data = value as Record<string, unknown>
  if (data.sourceId !== 'cqupt-jwc' || typeof data.fetchedAt !== 'string' || !Number.isFinite(Date.parse(data.fetchedAt)) || !Array.isArray(data.notices) || data.notices.length > 10) throw new Error('BAD_OUTPUT')
  for (const raw of data.notices) {
    if (!raw || typeof raw !== 'object') throw new Error('BAD_OUTPUT')
    const n = raw as Record<string, unknown>
    if (typeof n.title !== 'string' || !n.title || typeof n.url !== 'string' || !(n.publishedAt === null || typeof n.publishedAt === 'string')) throw new Error('BAD_OUTPUT')
    const url = new URL(n.url)
    if (url.protocol !== 'https:' || url.hostname !== 'jw.cqupt.edu.cn' || url.port || url.username || url.password) throw new Error('BAD_OUTPUT')
    if (n.content !== undefined && n.content !== null && typeof n.content !== 'string') throw new Error('BAD_OUTPUT')
    if (n.contentStatus !== undefined && n.contentStatus !== 'success' && n.contentStatus !== 'unavailable') throw new Error('BAD_OUTPUT')
  }
  return data as CampusData
}

export function createCampusNoticesAgent(manager: StdioMcpClientManager, store: InfoRecordStore): InfoAgent {
  let writes: Promise<void> = Promise.resolve()
  return {
    meta: {
      name: 'campus.notices', description: '获取重庆邮电大学教务处公开通知', tags: ['campus', 'notice', 'cqupt'],
      inputSchema: { type: 'object', properties: { limit: { type: 'integer' }, includeContent: { type: 'boolean' } } },
      modes: ['pull'], recordTypes: ['notice'], backend: 'mcp', timeoutMs: 180_000, isConcurrencySafe: true,
    },
    async execute(req, deps): Promise<InfoResult> {
      const started = Date.now()
      const input = req.input as { limit?: unknown; includeContent?: unknown }
      if (!input || typeof input !== 'object' || (input.limit !== undefined && (!Number.isInteger(input.limit) || Number(input.limit) < 1 || Number(input.limit) > 10)) || (input.includeContent !== undefined && typeof input.includeContent !== 'boolean')) return { ok: false, error: { code: 'BAD_INPUT', message: 'Invalid campus notice arguments', retryable: false } }
      const cancelled = (): InfoResult => ({ ok: false, error: { code: 'CANCELLED', message: 'Campus notice fetch cancelled', retryable: true } })
      if (deps.signal?.aborted) return cancelled()
      const response = await manager.callTool('campus', { name: 'campus_notices_fetch', arguments: { limit: input.limit ?? 5, includeContent: input.includeContent ?? false } })
      if (deps.signal?.aborted) return cancelled()
      if (!response.ok) {
        let code = response.error.code
        try { const body = JSON.parse(response.error.message) as { code?: unknown }; if (typeof body.code === 'string') code = body.code } catch {}
        const retryable = ['NOTICE_FETCH_FAILED', 'MCP_NOT_READY', 'MCP_ERROR', 'TIMEOUT'].includes(code) || code.startsWith('NOTICE_HTTP_')
        return { ok: false, error: { code, message: 'Campus notice fetch failed', retryable } }
      }
      let data: CampusData
      try { data = parseData(JSON.parse(response.content.find(item => item.type === 'text')?.text ?? '')) }
      catch { return { ok: false, error: { code: 'BAD_OUTPUT', message: 'Invalid campus notice response', retryable: false } } }
      const write = async () => {
        if (deps.signal?.aborted) return false
        const existing = (await store.query({ namespaces: ['campus'], types: ['notice'] })).filter(record => record.namespace === 'campus')
        for (const notice of data.notices) {
          if (deps.signal?.aborted) return false
          const old = existing.find(record => (record.payload as Notice)?.url === notice.url)
          if (old && (notice.contentStatus !== 'success' || (old.payload as Notice).contentStatus === 'success')) continue
          const record = { id: randomUUID(), namespace: 'campus', type: 'notice', ts: Date.now(), source: 'cqupt-jwc', urgency: 0 as const, ttlDays: 30, payload: notice, ...(old ? { supersedes: old.id } : {}) }
          await store.append(record)
          existing.push(record)
        }
        return !deps.signal?.aborted
      }
      const task = writes.then(write)
      writes = task.then(() => {}, () => {})
      try { if (!await task) return cancelled() } catch {
        deps.logger.warn('[campus] unable to persist notices')
        return { ok: false, error: { code: 'STORE_FAILED', message: 'Unable to persist campus notices', retryable: true } }
      }
      return { ok: true, data, tookMs: Date.now() - started, source: 'cqupt-jwc' }
    },
  }
}

export function infoAgentsCampus(ctx: Context) {
  if (process.env.CARAPACE_CAMPUS_AGENT_ENABLED !== '1') return
  const manager = ctx.get('stdioMcp') as StdioMcpClientManager
  ctx.infoAgents.register(createCampusNoticesAgent(manager, ctx.infoStore))
}
infoAgentsCampus.inject = ['stdioMcp', 'infoAgents', 'infoStore']
