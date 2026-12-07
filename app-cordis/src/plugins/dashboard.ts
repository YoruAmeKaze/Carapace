import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { serveDashboardAsset } from './dashboard-assets.js'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { trustChannelMessage } from '../services/channelIdentity.js'
import { createConnection } from 'node:net'
import type { Context } from '@deepseek-ai/cordis'
import type { CarapaceConfig } from '../config.js'
import type {
  RuntimePresentationEvent,
  RuntimePresentationMode,
  RuntimePresentationState,
} from '../types/runtime-presentation.js'

/** Dashboard HTTP server port (default 8200，可通过 DASHBOARD_PORT 环境变量覆盖) */
const DASHBOARD_PORT = Number(process.env.DASHBOARD_PORT ?? 8200)

/**
 * Carapace 仪表盘插件：
 * - 启动独立 HTTP 服务器（端口 8200），随 Carapace 一起运行
 * - 追踪飞书事件到达时间（最近文本/图片）
 * - 追踪 InfoAgents 注册状态
 * - 提供 /dashboard 页面（HTML，带自动刷新）和 /api/status JSON 接口
 * - 检测 Carapace 主服务 (8100) 和 Info-Receiver (8101) 端口可达性
 *
 * 访问：http://localhost:8200/dashboard
 */
export function dashboard(ctx: Context, config: CarapaceConfig) {
  const state = {
    feishu: { lastMessageAt: null as number | null, lastImageAt: null as number | null },
    carapacePort: config.port,
    receiverPort: config.infoReceiver.port,
  }

  const runtimeFocus = {
    status: 'Idle' as 'Idle' | 'Thinking' | 'Acting' | 'Waiting',
    description: 'Waiting for a signal that needs attention.',
    triggerSource: '—',
    attentionRule: '—',
    lastReflectionAt: null as number | null,
    timeline: [] as Array<{ at: number; label: string; detail: string }>,
  }
  const dashboardSessions = new Map<string, { id: string; expiresAt: number; csrf: string; pending?: string; pendingUntil?: number }>()
  const dashboardSecret = process.env.CARAPACE_DASHBOARD_AUTH_TOKEN?.trim() ?? ''
  const localAuth = dashboardSecret === ''

  function localBrowser(req: IncomingMessage): boolean {
    return req.socket.remoteAddress === '127.0.0.1'
      && req.headers['sec-fetch-site'] === 'same-origin'
      && !Object.keys(req.headers).some(name => name === 'forwarded' || name === 'via' || name === 'x-real-ip' || name.startsWith('x-forwarded-'))
  }

  function sameOrigin(req: IncomingMessage): boolean {
    const origin = req.headers.origin
    return typeof origin === 'string' && origin === `http://${req.headers.host}` && (req.headers.host === `127.0.0.1:${DASHBOARD_PORT}` || req.headers.host === `localhost:${DASHBOARD_PORT}`)
  }

  function dashboardSession(req: IncomingMessage): { token: string; id: string; csrf: string; pending?: string; expiresAt: number } | undefined {
    if (localAuth && !localBrowser(req)) return undefined
    const raw = typeof req.headers.cookie === 'string' ? req.headers.cookie : ''
    const token = raw.split(';').map(part => part.trim()).find(part => part.startsWith('carapace_dashboard_session='))?.slice('carapace_dashboard_session='.length)
    if (!token || !/^[a-f0-9]{64}$/.test(token)) return undefined
    const session = dashboardSessions.get(token)
    if (!session || session.expiresAt <= Date.now()) { dashboardSessions.delete(token); return undefined }
    return { token, ...session }
  }

  const dashboardConfirmation = {
    send(sessionId: string, text: string): boolean {
      const id = sessionId.startsWith('dashboard:') ? sessionId.slice('dashboard:'.length) : ''
      const session = [...dashboardSessions.values()].find(item => item.id === id)
      if (!session || session.expiresAt <= Date.now() || (session.pending && (session.pendingUntil ?? 0) > Date.now())) return false
      session.pending = text
      session.pendingUntil = Date.now() + 300_000
      return true
    },
  }
  ctx.provide('dashboardConfirmation', dashboardConfirmation)
  let cognitionCoreFaulted = false
  function pushFocusEvent(label: string, detail: string): void {
    runtimeFocus.timeline.unshift({ at: Date.now(), label, detail })
    runtimeFocus.timeline.splice(3)
  }

  const unsubscribers = [
    ctx.on('feishu/message', () => { state.feishu.lastMessageAt = Date.now() }),
    ctx.on('feishu/image', () => { state.feishu.lastImageAt = Date.now() }),
    ctx.on('carapace/attention', (item: { source?: string; ruleId?: string; reason?: string }) => {
      runtimeFocus.status = 'Waiting'
      runtimeFocus.triggerSource = item.source ?? 'runtime'
      runtimeFocus.attentionRule = item.ruleId ?? '—'
      runtimeFocus.description = item.reason ?? 'An attention signal is waiting to be processed.'
      pushFocusEvent('Attention triggered', `${runtimeFocus.triggerSource} / ${runtimeFocus.attentionRule}`)
    }),
    ctx.on('cognition/started', () => {
      cognitionCoreFaulted = false
      runtimeFocus.status = 'Thinking'
      runtimeFocus.description = 'Carapace is evaluating the current attention signal.'
      pushFocusEvent('Cognition started', runtimeFocus.attentionRule)
    }),
    ctx.on('cognition/completed', () => {
      cognitionCoreFaulted = false
      runtimeFocus.status = 'Idle'
      runtimeFocus.description = 'The last cognition completed; Carapace is monitoring for the next signal.'
      pushFocusEvent('Cognition completed', runtimeFocus.attentionRule)
    }),
    ctx.on('cognition/failed', () => {
      cognitionCoreFaulted = true
      runtimeFocus.status = 'Idle'
      runtimeFocus.description = 'The last cognition ended without a result.'
      pushFocusEvent('Cognition failed', runtimeFocus.attentionRule)
    }),
    ctx.on('carapace/action-result', (result: { action?: string; success?: boolean }) => {
      runtimeFocus.status = 'Acting'
      runtimeFocus.description = result.success === false ? 'The latest action needs attention.' : 'Carapace is applying the selected action.'
      pushFocusEvent('Action completed', result.action ?? 'runtime action')
      setTimeout(() => { if (runtimeFocus.status === 'Acting') runtimeFocus.status = 'Idle' }, 1200)
    }),
  ]

  function getInfoAgents(): { name: string; description: string; modes: string[] }[] {
    const registry = ctx.get('infoAgents')
    if (!registry) return []
    return registry.metas().map((m: { name: string; description: string; modes?: string[] }) => ({
      name: m.name,
      description: m.description ?? '',
      modes: m.modes ?? ['pull'],
    }))
  }

  function probePort(port: number, host = '127.0.0.1'): Promise<boolean> {
    return new Promise((resolve) => {
      const socket = createConnection({ port, host, timeout: 100 })
      socket.on('connect', () => { socket.destroy(); resolve(true) })
      socket.on('timeout', () => { socket.destroy(); resolve(false) })
      socket.on('error', () => { resolve(false) })
      setTimeout(() => resolve(false), 100)
    })
  }

  function relTime(ts: number | null): string {
    if (ts === null) return '—'
    const diff = Date.now() - ts
    if (diff < 60_000) return `${Math.floor(diff / 1000)}s ago`
    if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`
    return `${Math.floor(diff / 3_600_000)}h ago`
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://localhost:${DASHBOARD_PORT}`)
    if (serveDashboardAsset(url.pathname, req, res)) return
    if (url.pathname === '/api/dashboard/auth' && req.method === 'POST') {
      void handleDashboardAuth(req, res)
    } else if (url.pathname === '/api/dashboard/confirmation' && req.method === 'POST') {
      void handleDashboardConfirmation(req, res)
    } else if (url.pathname === '/api/dashboard/reminders' && req.method === 'GET') {
      handleDashboardReminders(req, res)
    } else if (url.pathname.startsWith('/api/runtime/') && req.method === 'OPTIONS') {
      setRuntimeCors(res)
      res.writeHead(204)
      res.end()
    } else if (url.pathname === '/api/status') {
      void handleStatus(req, res)
    } else if (url.pathname === '/api/events') {
      void handleEvents(req, res)
    } else if (url.pathname === '/api/world-state') {
      void handleWorldState(req, res)
    } else if (url.pathname === '/api/attention') {
      void handleAttention(req, res)
    } else if (url.pathname === '/debug/publish-event' && req.method === 'POST') {
      void handleDebugPublishEvent(req, res)
    } else if (url.pathname === '/api/memory') {
      void handleMemory(req, res)
    } else if (url.pathname === '/api/runtime/state') {
      void handleRuntimePresentationState(req, res)
    } else if (url.pathname === '/api/runtime/skills') {
      void handleRuntimeSkills(url, res)
    } else if (url.pathname === '/api/runtime/events') {
      void handleRuntimePresentationEvents(req, res)
    } else if (url.pathname === '/api/runtime/stream' && req.method === 'GET') {
      void handleRuntimePresentationStream(req, res)
    } else if (url.pathname === '/api/runtime/commands' && req.method === 'POST') {
      setRuntimeCors(res)
      void handleChat(req, res)
    } else if (url.pathname === '/api/runtime/ingest' && req.method === 'POST') {
      void handleRuntimeIngest(req, res)
    } else if (url.pathname === '/api/chat' && req.method === 'POST') {
      void handleChat(req, res)
    } else if (url.pathname === '/api/stream' && req.method === 'GET') {
      void handleStream(req, res)
    } else if (url.pathname === '/dashboard' || url.pathname === '/') {
      void handleDashboard(req, res)
    } else {
      sendJson(res, 404, { ok: false, error: 'not found' })
    }
  })

  server.on('error', (err: Error) => {
    ctx.logger.error('[dashboard] HTTP server 错误: %s', err.message)
  })

  async function handleStatus(_req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Dashboard and Runtime share this process. A separate 8100 listener is
    // optional, so probing it made a healthy local Runtime appear offline.
    const receiverOk = await probePort(state.receiverPort)
    const carapaceOk = true
    const agents = getInfoAgents()
    const scheduler = ctx.get('cognitiveScheduler') as { getPendingCount(): number; isCognitionRunning(): boolean } | undefined
    sendJson(res, 200, {
      ok: true, ts: Date.now(),
      services: { carapace: { port: state.carapacePort, reachable: carapaceOk }, infoReceiver: { port: state.receiverPort, reachable: receiverOk } },
      feishu: { lastMessageAt: state.feishu.lastMessageAt, lastImageAt: state.feishu.lastImageAt, lastMessageRel: relTime(state.feishu.lastMessageAt), lastImageRel: relTime(state.feishu.lastImageAt) },
      infoAgents: agents,
      runtime: {
        ...runtimeFocus,
        activeTasks: scheduler?.getPendingCount() ?? 0,
        cognitionRunning: scheduler?.isCognitionRunning() ?? false,
      },
    })
  }

  /**
   * Frontend-facing Runtime projection. It deliberately reads existing services
   * without exposing their internal models or creating another state manager.
   */
  async function getRuntimePresentationState(): Promise<RuntimePresentationState> {
    const scheduler = ctx.get('cognitiveScheduler') as
      | { getPendingCount(): number; isCognitionRunning(): boolean }
      | undefined
    const cognitionActive = scheduler?.isCognitionRunning() ?? false
    const mode = toPresentationMode(runtimeFocus.status, cognitionActive)
    const memory = await getPresentationMemory()
    const bus = ctx.get('eventBus') as
      | { recent(n: number): Array<{ id?: string; source?: string; type?: string; timestamp?: number; data?: Record<string, unknown> }> }
      | undefined

    return {
      version: 1,
      updatedAt: Date.now(),
      mode,
      focus: {
        label: runtimeFocus.description,
        source: runtimeFocus.triggerSource === '—' ? null : runtimeFocus.triggerSource,
        reason: runtimeFocus.attentionRule === '—' ? null : runtimeFocus.attentionRule,
      },
      cognition: { active: cognitionActive },
      cognitionCoreReady: Boolean(ctx.get('cognitionCore')) && !cognitionCoreFaulted,
      tasks: {
        active: cognitionActive ? 1 : 0,
        pendingAttention: scheduler?.getPendingCount() ?? 0,
      },
      agents: getInfoAgents().map((agent) => ({
        id: agent.name,
        status: 'online' as const,
        capabilities: agent.modes,
      })),
      memory,
      recentEvents: bus?.recent(3).map(projectRuntimeEvent) ?? [],
    }
  }

  function toPresentationMode(status: typeof runtimeFocus.status, cognitionActive: boolean): RuntimePresentationMode {
    if (cognitionActive || status === 'Thinking') return 'cognition'
    if (status === 'Acting') return 'acting'
    if (status === 'Waiting') return 'waiting'
    return 'idle'
  }

  async function getPresentationMemory(): Promise<RuntimePresentationState['memory']> {
    const empty: RuntimePresentationState['memory'] = {
      total: 0,
      layers: [
        { id: 'projects', count: 0, updatedAt: null },
        { id: 'preferences', count: 0, updatedAt: null },
        { id: 'knowledge', count: 0, updatedAt: null },
        { id: 'experiences', count: 0, updatedAt: null },
      ],
    }
    const store = ctx.get('infoStore') as
      | { query(opts: { namespaces?: string[]; limit?: number }): Promise<unknown[]>; namespaces?: () => string[] }
      | undefined
    if (!store) return empty

    const namespaceLayer: Record<string, RuntimePresentationState['memory']['layers'][number]['id']> = {
      'food-agent': 'projects',
      preferences: 'preferences',
      knowledge: 'knowledge',
      experiences: 'experiences',
      memory: 'experiences',
    }
    const layers = new Map(empty.layers.map((layer) => [layer.id, { ...layer }]))
    const namespaces = store.namespaces?.() ?? Object.keys(namespaceLayer)

    try {
      for (const namespace of namespaces) {
        const layerId = namespaceLayer[namespace]
        if (!layerId) continue
        const records = await store.query({ namespaces: [namespace], limit: 200 }) as Array<{ ts?: number }>
        const layer = layers.get(layerId)
        if (!layer) continue
        layer.count += records.length
        for (const record of records) {
          if (typeof record.ts === 'number' && (layer.updatedAt === null || record.ts > layer.updatedAt)) {
            layer.updatedAt = record.ts
          }
        }
      }
    } catch (err) {
      ctx.logger.warn('[runtime-presentation] memory projection failed: %s', err instanceof Error ? err.message : String(err))
    }

    const projectedLayers = Array.from(layers.values())
    return { total: projectedLayers.reduce((sum, layer) => sum + layer.count, 0), layers: projectedLayers }
  }

  function projectRuntimeEvent(event: {
    id?: string; source?: string; type?: string; timestamp?: number; data?: Record<string, unknown>
  }): RuntimePresentationEvent {
    const source = event.source ?? null
    const at = event.timestamp ?? Date.now()
    const id = event.id ?? `runtime-${at}`
    if (source === 'dashboard' && event.type === 'message') {
      const text = typeof event.data?.text === 'string' ? event.data.text : ''
      return {
        id, type: 'message.received', at, source, summary: 'Message received',
        correlationId: typeof event.data?.correlationId === 'string' ? event.data.correlationId : (typeof event.data?.id === 'string' ? event.data.id : undefined),
        messageId: typeof event.data?.messageId === 'string' ? event.data.messageId : id,
        sequence: typeof event.data?.sequence === 'number' ? event.data.sequence : undefined,
        idempotencyKey: typeof event.data?.idempotencyKey === 'string' ? event.data.idempotencyKey : undefined,
        message: { direction: 'incoming', text },
      }
    }
    if (source === 'im.qq' && event.type === 'im.message.received') {
      const envelope = event.data?.envelope && typeof event.data.envelope === 'object'
        ? event.data.envelope as Record<string, unknown>
        : undefined
      const metadata = envelope?.metadata && typeof envelope.metadata === 'object'
        ? envelope.metadata as Record<string, unknown>
        : undefined
      const isGroup = metadata?.isGroup === true
      const conversationId = String(envelope?.conversationId ?? '')
      const senderId = String(envelope?.senderId ?? '')
      const senderName = typeof metadata?.senderName === 'string' && metadata.senderName.trim()
        ? metadata.senderName.trim()
        : senderId
      const origin = isGroup
        ? `来自 QQ 群聊 ${conversationId}，发送者 ${senderName}（QQ ${senderId}）`
        : `来自 QQ 用户 ${senderName}（QQ ${senderId}）`
      const attachments = Array.isArray(metadata?.attachments)
        ? metadata.attachments.filter((item): item is Record<string, unknown> => !!item && typeof item === 'object').map((item) => ({
          kind: typeof item.kind === 'string' ? item.kind : 'file',
          name: typeof item.name === 'string' ? item.name : '',
          ref: typeof item.ref === 'string' ? item.ref : '',
        })).filter((item) => item.ref || item.name)
        : []
      const content = typeof envelope?.content === 'string' ? envelope.content : ''
      const attachmentHint = attachments.length > 0
        ? `\nQQ附件（仅供判断；下载需当前 Action 清单明确提供）：${JSON.stringify(attachments)}`
        : ''
      const text = `${content}${attachmentHint}`
      return {
        id, type: 'message.received', at, source, summary: origin,
        correlationId: typeof envelope?.messageId === 'string' ? envelope.messageId : id,
        messageId: typeof envelope?.messageId === 'string' ? envelope.messageId : id,
        message: { direction: 'incoming', text },
      }
    }
    if (source === 'carapace' && event.type === 'dashboard-reply') {
      const text = typeof event.data?.reply === 'string' ? event.data.reply : ''
      return {
        id, type: 'message.completed', at, source: 'carapace', summary: 'Response ready',
        correlationId: typeof event.data?.correlationId === 'string'
          ? event.data.correlationId
          : (typeof event.data?.id === 'string' ? event.data.id : undefined),
        messageId: typeof event.data?.messageId === 'string' ? event.data.messageId : undefined,
        sequence: typeof event.data?.sequence === 'number' ? event.data.sequence : undefined,
        next: event.data?.next === 'continue' || event.data?.next === 'done' || event.data?.next === 'wait'
          ? event.data.next
          : undefined,
        message: { direction: 'outgoing', text },
      }
    }
    if (event.type === 'action-result') {
      return { id, type: 'action.executed', at, source, summary: 'Action completed' }
    }
    return { id, type: 'runtime.event', at, source, summary: `${source ?? 'runtime'} event received` }
  }

  function handleRuntimePresentationState(_req: IncomingMessage, res: ServerResponse): void {
    void getRuntimePresentationState().then((state) => sendRuntimeJson(res, 200, { ok: true, state }))
      .catch((err: unknown) => sendRuntimeJson(res, 500, { ok: false, error: String(err) }))
  }

  function handleRuntimePresentationEvents(req: IncomingMessage, res: ServerResponse): void {
    const bus = ctx.get('eventBus') as
      | { recent(n: number): Array<{ id?: string; source?: string; type?: string; timestamp?: number; data?: Record<string, unknown> }> }
      | undefined
    if (!bus) {
      sendRuntimeJson(res, 503, { ok: false, error: 'Runtime event stream is unavailable' })
      return
    }
    const url2 = new URL(req.url ?? '/', `http://localhost:${DASHBOARD_PORT}`)
    const limit = Math.min(Math.max(Number(url2.searchParams.get('limit') ?? 50), 1), 200)
    sendRuntimeJson(res, 200, { ok: true, events: bus.recent(limit).map(projectRuntimeEvent) })
  }

  function handleRuntimePresentationStream(req: IncomingMessage, res: ServerResponse): void {
    const bus = ctx.get('eventBus') as
      | { subscribe(filter: Record<string, unknown>, handler: (event: unknown) => void): () => void }
      | undefined
    if (!bus) {
      sendRuntimeJson(res, 503, { ok: false, error: 'Runtime event stream is unavailable' })
      return
    }
    setRuntimeCors(res)
    res.writeHead(200, {
      'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
    })
    const write = (event: RuntimePresentationEvent) => res.write(`event: runtime-event\ndata: ${JSON.stringify(event)}\n\n`)
    const writeState = () => {
      void getRuntimePresentationState().then((state) => res.write(`event: runtime-state\ndata: ${JSON.stringify(state)}\n\n`)).catch(() => undefined)
    }
    writeState()
    const unsubscribers = [
      bus.subscribe({ minPriority: 0 }, (event) => { write(projectRuntimeEvent(event as Parameters<typeof projectRuntimeEvent>[0])); writeState() }),
      ctx.on('carapace/attention', (item: { id: string; source?: string }) => {
        write({ id: item.id, type: 'attention.created', at: Date.now(), source: item.source ?? null, summary: 'New attention requires review' }); writeState()
      }),
      ctx.on('cognition/started', (sessionId: string, requestId?: string) => {
        write({ id: sessionId, type: 'cognition.started', at: Date.now(), source: 'carapace', summary: 'Cognition started', correlationId: requestId }); writeState()
      }),
      ctx.on('cognition/completed', (sessionId: string, result?: { requestId?: string }) => {
        write({ id: sessionId, type: 'cognition.completed', at: Date.now(), source: 'carapace', summary: 'Cognition completed', correlationId: result?.requestId }); writeState()
      }),
      ctx.on('cognition/failed', (sessionId: string, detail?: unknown) => {
        const requestId = detail && typeof detail === 'object' && 'requestId' in detail
          ? String((detail as { requestId: unknown }).requestId)
          : undefined
        write({ id: sessionId, type: 'cognition.failed', at: Date.now(), source: 'carapace', summary: 'Cognition did not complete', correlationId: requestId }); writeState()
      }),
      ctx.on('carapace/cognition-output', (output: { actionIntent?: { action?: string }; dashboardMessageId?: string }) => {
        if (output.actionIntent?.action !== 'silent' || !output.dashboardMessageId) return
        write({
          id: `silent-${output.dashboardMessageId}-${Date.now()}`,
          type: 'message.silent',
          at: Date.now(),
          source: 'carapace',
          summary: 'No response required',
          correlationId: output.dashboardMessageId,
        })
      }),
    ]
    const ping = setInterval(() => res.write(': ping\n\n'), 15_000)
    req.on('close', () => { clearInterval(ping); unsubscribers.forEach((unsubscribe) => unsubscribe()) })
  }

  /**
   * Carapace Runtime EventStream 端点（Phase 0+1）：
   * - 返回 EventBus 滑动窗口中最近的 CarapaceEvent 列表
   * - query 参数：?limit=N（默认 50，上限 500）&source=feishu（可选过滤）
   * - EventBus 未注入时返回 503
   */
  async function handleEvents(_req: IncomingMessage, res: ServerResponse): Promise<void> {
    const bus = ctx.get('eventBus') as
      | { recent(n: number, filter?: { source?: string }): unknown[]; size(): number }
      | undefined
    if (!bus) {
      sendJson(res, 503, { ok: false, error: 'EventBus 未启用，设置 CARAPACE_RUNTIME_ENABLED=1 启用 Persistent Context Runtime' })
      return
    }
    const url2 = new URL(_req.url ?? '/', `http://localhost:${DASHBOARD_PORT}`)
    const limit = Math.min(Math.max(Number(url2.searchParams.get('limit') ?? 50), 1), 500)
    const source = url2.searchParams.get('source')
    const filter = source ? { source } : undefined
    const events = bus.recent(limit, filter)
    sendJson(res, 200, {
      ok: true,
      ts: Date.now(),
      count: events.length,
      bufferSize: bus.size(),
      events,
    })
  }

  /**
   * Carapace Runtime WorldState 端点（Phase 2.A）：
   * - 返回当前 WorldState 快照（WorldStateUpdater 提供 getState()）
   * - WorldState 未注入时返回 503（Carapace Runtime 未启用 / WorldState 单独关闭）
   */
  async function handleWorldState(_req: IncomingMessage, res: ServerResponse): Promise<void> {
    const ws = ctx.get('worldState') as
      | { getState(): unknown }
      | undefined
    if (!ws) {
      sendJson(res, 503, { ok: false, error: 'WorldState 未启用，设置 CARAPACE_RUNTIME_ENABLED=1 启用 Persistent Context Runtime，且 CARAPACE_WORLD_STATE_ENABLED 不为 0' })
      return
    }
    const state = ws.getState()
    sendJson(res, 200, {
      ok: true,
      ts: Date.now(),
      state,
    })
  }

  /**
   * Phase 3：Attention Engine 状态端点
   * - GET /api/attention → 200 {ok, ts, ruleCount}（当前注册规则数）
   * - POST /api/attention/evaluate  Body: {event?, state?} → 200 {items}
   *   - 手动触发一次评估（用于测试 attention 规则）
   * - Attention 未注入返回 503
   */
  async function handleAttention(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const att = ctx.get('attention') as
      | { ruleCount(): number; evaluate(input: unknown): unknown[] }
      | undefined
    if (!att) {
      sendJson(res, 503, { ok: false, error: 'Attention Engine 未启用，设置 CARAPACE_RUNTIME_ENABLED=1 启用 Persistent Context Runtime，且 CARAPACE_ATTENTION_ENABLED 不为 0' })
      return
    }

    if (req.method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        ts: Date.now(),
        ruleCount: att.ruleCount(),
      })
      return
    }

    if (req.method === 'POST' && req.url?.endsWith('/evaluate')) {
      const ws = ctx.get('worldState') as { getState(): unknown } | undefined
      if (!ws) {
        sendJson(res, 503, { ok: false, error: 'WorldState 未启用，evaluate 需要 worldState' })
        return
      }
      // 读取 body
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > 8192) {
          sendJson(res, 413, { ok: false, error: 'body too large（>8KB）' })
          req.destroy()
          return
        }
        chunks.push(chunk as Buffer)
      }
      const body = Buffer.concat(chunks).toString('utf8')
      let payload: { event?: unknown; state?: unknown }
      try { payload = JSON.parse(body) } catch { sendJson(res, 400, { ok: false, error: 'invalid json' }); return }

      // 类型守卫：简单判断 event/state 形态（dashboard 仅做最浅校验，不做 schema 验证）
      const stateObj = (payload.state && typeof payload.state === 'object' && payload.state !== null)
        ? payload.state as Record<string, unknown>
        : ws.getState() as Record<string, unknown>
      const eventObj = (payload.event && typeof payload.event === 'object' && payload.event !== null)
        ? payload.event as Record<string, unknown>
        : null

      const items = att.evaluate({
        event: eventObj as never,  // AttentionEngine.evaluate 内部会 narrow；dashboard 仅做转发
        state: stateObj as never,
        prevState: undefined,
      })
      sendJson(res, 200, {
        ok: true,
        ts: Date.now(),
        count: items.length,
        items,
      })
      return
    }

    sendJson(res, 405, { ok: false, error: 'method not allowed' })
  }

  /**
   * Memory Ocean 统计端点：
   * - 查询 infoStore 各 namespace 的记录数与最新时间戳
   * - namespace 映射为 4 个语义层：Projects / Preferences / Knowledge / Experiences
   * - infoStore 未注入时返回 503
   */
  async function handleMemory(_req: IncomingMessage, res: ServerResponse): Promise<void> {
    const store = ctx.get('infoStore') as
      | { query(opts: { namespaces?: string[]; limit?: number }): Promise<unknown[]>; namespaces?: () => string[] }
      | undefined
    if (!store) {
      sendJson(res, 503, { ok: false, error: 'infoStore 未启用' })
      return
    }

    // 语义 namespace → 展示层映射
    const LAYER_MAP: Record<string, string> = {
      'food-agent': 'Projects',
      'preferences': 'Preferences',
      'knowledge': 'Knowledge',
      'experiences': 'Experiences',
      'memory': 'Experiences',
    }

    const layerCounts: { Projects: { count: number; latestTs: number | null }; Preferences: { count: number; latestTs: number | null }; Knowledge: { count: number; latestTs: number | null }; Experiences: { count: number; latestTs: number | null } } = {
      Projects: { count: 0, latestTs: null },
      Preferences: { count: 0, latestTs: null },
      Knowledge: { count: 0, latestTs: null },
      Experiences: { count: 0, latestTs: null },
    }

    try {
      // 查询所有 namespace（取最新 1 条记录判断是否存在）
      const nsList = (store as { namespaces?: () => string[] }).namespaces?.() ?? []
      const allNamespaces = nsList.length ? nsList : ['food-agent', 'preferences', 'knowledge', 'experiences', 'memory']

      for (const ns of allNamespaces) {
        const records = await store.query({ namespaces: [ns], limit: 200 }) as Array<{ ts?: number }>
        const layer = LAYER_MAP[ns] ?? null
        if (records.length > 0) {
          const latestTs = Math.max(...records.map((r) => r.ts ?? 0))
          if (layer) {
            const target = layerCounts[layer as keyof typeof layerCounts]
            if (target) {
              target.count += records.length
              if (!target.latestTs || latestTs > target.latestTs) {
                target.latestTs = latestTs
              }
            }
          }
        }
      }

      sendJson(res, 200, {
        ok: true,
        ts: Date.now(),
        layers: [
          { key: 'Projects', label: 'Projects', count: layerCounts.Projects.count, latestTs: layerCounts.Projects.latestTs },
          { key: 'Preferences', label: 'Preferences', count: layerCounts.Preferences.count, latestTs: layerCounts.Preferences.latestTs },
          { key: 'Knowledge', label: 'Knowledge', count: layerCounts.Knowledge.count, latestTs: layerCounts.Knowledge.latestTs },
          { key: 'Experiences', label: 'Experiences', count: layerCounts.Experiences.count, latestTs: layerCounts.Experiences.latestTs },
        ],
      })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: String(err) })
    }
  }

  async function handleRuntimeSkills(url: URL, res: ServerResponse): Promise<void> {
    const catalog = ctx.get('skillCatalog') as
      | { list(): Array<{ id: string; category: { domain: string; subdomain: string; function: string }; summary: string; actions: string[]; risk: string; confirmation: string; available: boolean }> }
      | undefined
    if (!catalog) {
      sendRuntimeJson(res, 200, { ok: true, skills: [] })
      return
    }
    const domain = url.searchParams.get('domain') ?? undefined
    const subdomain = url.searchParams.get('subdomain') ?? undefined
    const functionName = url.searchParams.get('function') ?? undefined
    const skills = catalog.list().filter((skill) =>
      (!domain || skill.category.domain === domain)
      && (!subdomain || skill.category.subdomain === subdomain)
      && (!functionName || skill.category.function === functionName))
    sendRuntimeJson(res, 200, { ok: true, skills })
  }

  async function readDashboardBody(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > 4096) return undefined
      chunks.push(Buffer.from(chunk))
    }
    try {
      const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
    } catch { return undefined }
  }

  let authFailures = 0
  let authRetryAt = 0
  async function handleDashboardAuth(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader('Cache-Control', 'no-store')
    if (!sameOrigin(req) || (localAuth ? !localBrowser(req) : dashboardSecret.length < 32 || Date.now() < authRetryAt)) {
      sendJson(res, 403, { ok: false }); return
    }
    const body = await readDashboardBody(req)
    if (localAuth) {
      if (!body || Object.keys(body).length !== 0) { sendJson(res, 400, { ok: false }); return }
    } else {
      const supplied = typeof body?.token === 'string' ? Buffer.from(body.token) : Buffer.alloc(0)
      const expected = Buffer.from(dashboardSecret)
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
        if (++authFailures >= 5) { authRetryAt = Date.now() + 60_000; authFailures = 0 }
        sendJson(res, 401, { ok: false }); return
      }
      authFailures = 0
    }
    const previous = dashboardSession(req)
    if (localAuth && previous) { sendJson(res, 200, { ok: true, csrf: previous.csrf }); return }
    if (previous) dashboardSessions.delete(previous.token)
    for (const [token, session] of dashboardSessions) if (session.expiresAt <= Date.now()) dashboardSessions.delete(token)
    if (dashboardSessions.size >= 32) { sendJson(res, 503, { ok: false }); return }
    const token = randomBytes(32).toString('hex')
    const csrf = randomBytes(32).toString('hex')
    dashboardSessions.set(token, { id: `auth-${randomUUID()}`, csrf, expiresAt: Date.now() + 8 * 60 * 60_000 })
    res.setHeader('Set-Cookie', `carapace_dashboard_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800`)
    sendJson(res, 200, { ok: true, csrf })
  }

  async function handleDashboardConfirmation(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader('Cache-Control', 'no-store')
    const session = dashboardSession(req)
    if (!sameOrigin(req) || !session || req.headers['x-carapace-csrf'] !== session.csrf) { sendJson(res, 403, { ok: false }); return }
    const live = dashboardSessions.get(session.token)!
    const body = await readDashboardBody(req)
    if (body?.approval !== undefined) {
      if (typeof body.approval !== 'string' || !/^确认\s+[a-f0-9]{24}$/u.test(body.approval)) { sendJson(res, 400, { ok: false }); return }
      const message = { id: randomUUID(), text: body.approval, sessionId: session.id }
      trustChannelMessage(message, { senderId: session.id, sessionId: `dashboard:${session.id}`, messageId: message.id, text: message.text, receivedAt: Date.now(), expiresAt: session.expiresAt })
      ctx.emit('dashboard/action-confirmation', message)
      sendJson(res, 202, { ok: true })
      return
    }
    const prompt = (live.pendingUntil ?? 0) > Date.now() ? live.pending ?? null : null
    live.pending = undefined
    live.pendingUntil = undefined
    sendJson(res, 200, { ok: true, prompt })
  }
  function handleDashboardReminders(req: IncomingMessage, res: ServerResponse): void {
    res.setHeader('Cache-Control', 'no-store')
    const session = dashboardSession(req)
    if (!sameOrigin(req) || !session || req.headers['x-carapace-csrf'] !== session.csrf) { sendJson(res, 403, { ok: false }); return }
    const store = ctx.get('reminderStore') as import('../services/reminderStore.js').ReminderStore | undefined
    const reminders = store?.takeDashboardDeliveries(session.id, `dashboard:${session.id}`) ?? []
    const payload = reminders.map(item => {
      store?.markDelivered(item.id)
      return { id: item.id, text: item.text, dueAt: item.dueAt, timeZone: item.timeZone }
    })
    sendJson(res, 200, { ok: true, reminders: payload })
  }


  /**
   * 命令发送端点：POST /api/chat
   * Body: { text: string }
   * 行为：发射 dashboard/message；Runtime 启用时由 dashboard-adapter 发布到 EventBus。
   * 前端通过 SSE /api/stream 接收 carapace/dashboard-reply 事件。
   */
  async function handleChat(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return }

    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > 4096) { sendJson(res, 413, { ok: false, error: 'body too large' }); req.destroy(); return }
      chunks.push(chunk as Buffer)
    }
    let body: { text?: unknown; id?: unknown; sessionId?: unknown; clientId?: unknown; device?: unknown }
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { sendJson(res, 400, { ok: false, error: 'invalid json' }); return }

    const text = typeof body.text === 'string' ? body.text.trim() : ''
    if (!text) { sendJson(res, 400, { ok: false, error: 'text is required' }); return }

    const id = typeof body.id === 'string' ? body.id : `msg-${Date.now()}`

    // Dashboard 只产生输入事件；适配器负责 EventBus 翻译，避免通道直接依赖 Runtime。
    const clientSession = typeof body.sessionId === 'string'
      ? body.sessionId
      : typeof body.clientId === 'string' ? body.clientId : undefined
    const device = body.device === 'mobile' || body.device === 'tablet' || body.device === 'desktop'
      ? body.device
      : 'unknown'
    const session = dashboardSession(req)
    const authenticated = session && sameOrigin(req) && req.headers['x-carapace-csrf'] === session.csrf
    const message = { text, id, sessionId: authenticated ? session.id : clientSession, device }
    if (authenticated) trustChannelMessage(message, { senderId: session.id, sessionId: `dashboard:${session.id}`, messageId: id, text, receivedAt: Date.now(), expiresAt: session.expiresAt })
    ctx.emit('dashboard/message', message)
    ctx.logger.info('[dashboard-chat] 收到消息: %s', text.slice(0, 60))

    sendJson(res, 202, { ok: true, id, status: 'processing' })
  }

  /**
   * Local external-adapter ingress. The copied CARAPACE QQ bridge uses this endpoint
   * so its transport process can remain independent from DSH and still publish
   * the same normalized envelope into CARAPACE's EventBus.
   */
  async function handleRuntimeIngest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const bus = ctx.get('eventBus') as { publish(input: Record<string, unknown>): void } | undefined
    if (!bus) { sendJson(res, 503, { ok: false, error: 'EventBus 未启用' }); return }
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > 256 * 1024) { sendJson(res, 413, { ok: false, error: 'body too large' }); req.destroy(); return }
      chunks.push(chunk as Buffer)
    }
    let body: { envelope?: unknown }
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { sendJson(res, 400, { ok: false, error: 'invalid json' }); return }
    const envelope = body.envelope
    if (!envelope || typeof envelope !== 'object') { sendJson(res, 400, { ok: false, error: 'envelope is required' }); return }
    const value = envelope as Record<string, unknown>
    if (value.source !== 'im.qq' || value.direction !== 'in' || typeof value.messageId !== 'string' || typeof value.senderId !== 'string' || typeof value.conversationId !== 'string' || typeof value.content !== 'string') {
      sendJson(res, 400, { ok: false, error: 'invalid QQ envelope' }); return
    }
    bus.publish({ source: 'im.qq', type: 'im.message.received', data: { envelope: value }, priority: 1, sessionId: `qq:${value.conversationId}` })
    sendJson(res, 202, { ok: true, messageId: value.messageId })
  }

  /**
   * SSE 实时事件流：GET /api/stream
   * 前端 EventSource 连接此端点，接收 Carapace 内部事件推送。
   * 用于：命令回复实时显示、事件监听。
   * eventBus 未注入时返回 503。
   */
  async function handleStream(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const bus = ctx.get('eventBus') as
      | { subscribe(filter: Record<string, unknown>, handler: (event: unknown) => void): () => void; size(): number }
      | undefined
    if (!bus) {
      sendJson(res, 503, { ok: false, error: 'EventBus 未启用' })
      return
    }

    // CORS + SSE 头
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    })

    // 每秒 keepalive ping
    const pingInterval = setInterval(() => {
      res.write(': ping\n\n')
    }, 15_000)

    // 订阅 carapace 内部事件（source=carapace 的事件，包括 dashboard-reply）
    const unsubscribe = bus.subscribe({ minPriority: 1 }, (event: unknown) => {
      const ev = event as { source?: string; type?: string; data?: Record<string, unknown> }
      if (ev.source === 'carapace') {
        res.write(`event: carapace\ndata: ${JSON.stringify(ev)}\n\n`)
      }
    })

    // 客户端断开时清理
    req.on('close', () => {
      clearInterval(pingInterval)
      unsubscribe()
    })
  }

  /**
   * 调试端点（Phase 2.D）：POST /debug/publish-event
   * Body: { source, type, data?, priority? }
   * 仅本地开发用：直接调用 ctx.eventBus.publish()，便于手动验证 reducer 链路。
   * 生产环境应在反向代理（Nginx / Caddy）层禁用此端点。
   */
  async function handleDebugPublishEvent(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const bus = ctx.get('eventBus') as
      | { publish: (input: { source: string; type: string; data?: Record<string, unknown>; priority?: number }) => void }
      | undefined
    if (!bus) {
      sendJson(res, 503, { ok: false, error: 'EventBus 未启用，设置 CARAPACE_RUNTIME_ENABLED=1 启用 Persistent Context Runtime' })
      return
    }
    // 读取 body（限制 8KB；调试用不需要大 payload）
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > 8192) {
        sendJson(res, 413, { ok: false, error: 'body too large（>8KB）' })
        req.destroy()
        return
      }
      chunks.push(chunk as Buffer)
    }
    const body = Buffer.concat(chunks).toString('utf8')
    let payload: { source?: unknown; type?: unknown; data?: unknown; priority?: unknown }
    try {
      payload = JSON.parse(body) as typeof payload
    } catch {
      sendJson(res, 400, { ok: false, error: 'invalid json' })
      return
    }
    if (typeof payload.source !== 'string' || typeof payload.type !== 'string') {
      sendJson(res, 400, { ok: false, error: '需要 source + type（string）' })
      return
    }
    bus.publish({
      source: payload.source,
      type: payload.type,
      data: (typeof payload.data === 'object' && payload.data !== null) ? payload.data as Record<string, unknown> : {},
      priority: typeof payload.priority === 'number' ? payload.priority : undefined,
    })
    sendJson(res, 200, {
      ok: true,
      ts: Date.now(),
      published: { source: payload.source, type: payload.type },
    })
  }

  async function handleDashboard(_req: IncomingMessage, res: ServerResponse): Promise<void> {
    const receiverOk = await probePort(state.receiverPort)
    const carapaceOk = true
    const agents = getInfoAgents()

    const html = `<!DOCTYPE html>
<html lang="zh">
<head>
<meta charset="utf-8">
<title>Carapace — Personal Intelligence System</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<script type="importmap">{"imports":{"three":"/dashboard/assets/three.module.js"}}</script>
<style>
:root {
  --ff: 'Inter', -apple-system, sans-serif;
  --mono: 'Space Mono', monospace;
}

*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

body {
  font-family: var(--ff);
  background: var(--bg);
  color: var(--text);
  min-height: 100vh;
  overflow-x: hidden;
  -webkit-font-smoothing: antialiased;
}

/* ---- Grain texture ---- */
body::before {
  content: '';
  position: fixed;
  inset: 0;
  background-image: url("data:image/svg+xml,%3Csvg viewBox='0 0 200 200' xmlns='http://www.w3.org/2000/svg'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.75' numOctaves='4' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E");
  opacity: 0.03;
  pointer-events: none;
  z-index: 2;
}

/* ---- Ambient light beam (Raycast-style diagonal energy) ---- */
.ambient {
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: 0;
  overflow: hidden;
}

.underwater-canvas {
  position: fixed;
  inset: 0;
  width: 100%;
  height: 100%;
  z-index: 1;
  pointer-events: none;
  opacity: .82;
  mix-blend-mode: screen;
}

.ambient::before {
  content: '';
  position: absolute;
  top: -50%;
  left: 50%;
  transform: translateX(-50%);
  width: 160vw;
  height: 160vh;
  background: conic-gradient(
    from 200deg at 55% 40%,
    transparent 0deg,
    rgba(255, 255, 255, 0.012) 55deg,
    rgba(255, 255, 255, 0.018) 90deg,
    rgba(255, 255, 255, 0.008) 130deg,
    transparent 170deg
  );
  animation: ambientShift 25s ease-in-out infinite alternate;
}

.ambient::after {
  content: '';
  position: absolute;
  bottom: -30%;
  right: -15%;
  width: 70vw;
  height: 70vh;
  background: radial-gradient(ellipse at 85% 85%, rgba(34, 211, 238, 0.035) 0%, rgba(99, 179, 237, 0.02) 40%, transparent 65%);
}

@keyframes ambientShift {
  0%   { transform: translateX(-50%) rotate(0deg) scale(1); opacity: 1; }
  100% { transform: translateX(-50%) rotate(5deg) scale(1.05); opacity: 0.6; }
}

/* ---- Scan line overlay (TE-inspired) ---- */
.scanlines {
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: 4;
  background: repeating-linear-gradient(
    0deg,
    transparent,
    transparent 2px,
    rgba(0,0,0,0.03) 2px,
    rgba(0,0,0,0.03) 4px
  );
}

/* Theme entry remains available for future visual packs. Carapace Prime is the
   only currently installed theme. */
.tpicker { position: fixed; top: 20px; right: 20px; z-index: 9999; display: flex; flex-direction: column; align-items: flex-end; }
.tbtn { width: 40px; height: 40px; border-radius: 50%; background: rgba(0,0,0,.72); border: 1px solid rgba(255,255,255,.14); cursor: pointer; display: flex; align-items: center; justify-content: center; font-size: 17px; color: var(--muted); transition: all .25s ease; box-shadow: 0 2px 20px rgba(0,0,0,.5); }
.tbtn:hover { border-color: rgba(255,255,255,.32); color: var(--text); transform: scale(1.06); }
.tmenu { position: absolute; top: 50px; right: 0; background: rgba(0,0,0,.92); border: 1px solid rgba(255,255,255,.1); border-radius: 10px; padding: 8px; min-width: 150px; box-shadow: 0 8px 40px rgba(0,0,0,.7); opacity: 0; pointer-events: none; transform: translateY(-8px) scale(.96); transition: all .2s ease; }
.tmenu.open { opacity: 1; pointer-events: auto; transform: translateY(0) scale(1); }
.titem { display: flex; align-items: center; gap: 10px; padding: 9px 12px; border-radius: 8px; cursor: pointer; font-size: 12px; color: var(--muted); transition: all .15s ease; white-space: nowrap; }
.titem:hover, .titem.active { background: rgba(255,255,255,.06); color: var(--text); }
.tdot { width: 8px; height: 8px; border-radius: 50%; background: #fff; flex-shrink: 0; }

/* ---- Layout — snap scrolling ---- */
html, body {
  height: 100%;
  overflow: hidden;
  margin: 0;
  padding: 0;
}

/* Main scroll viewport */
.snap-viewport {
  position: fixed;
  inset: 0;
  overflow: hidden;
  scroll-snap-type: none;
  scroll-behavior: auto;
  z-index: 3;
  /* Hide scrollbar */
  scrollbar-width: none;
  -ms-overflow-style: none;
}

.snap-viewport::-webkit-scrollbar { display: none; }

/* Each page is a full-height snap stop */
.page {
  min-height: 100vh;
  scroll-snap-align: start;
  scroll-margin-top: 0;
  position: relative;
}

.wrap {
  max-width: 1200px;
  margin: 0 auto;
  padding: 0 56px;
  position: relative;
  z-index: 3;
}

@media (max-width: 768px) {
  .wrap { padding: 0 24px; }
}

/* ---- HERO ---- */
.hero {
  min-height: 100vh;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: flex-start;
  padding-top: 8vh;
  text-align: center;
  position: relative;
}

.hero-eyebrow {
  font-size: 11px;
  font-weight: 500;
  letter-spacing: 0.35em;
  text-transform: uppercase;
  color: var(--muted);
  margin-top: 0;
  margin-bottom: 14px;
  opacity: 0;
  animation: aUp 0.9s ease 0.15s forwards;
}

.hero-title {
  font-size: clamp(88px, 17vw, 168px);
  font-weight: 700;
  letter-spacing: 0.08em;
  line-height: 0.88;
  margin-top: 0;
  margin-bottom: 0;
  position: relative;
  display: flex;
  justify-content: center;
}

/* Each layer — relative so they stack naturally, not positioned */
.t-cyan, .t-blue, .t-pink, .t-white {
  position: absolute;
  top: 0;
}

/* <b> holds the solid fill + glow; animation drives a gentle drift */
.t-cyan > b, .t-blue > b, .t-pink > b, .t-white > b {
  display: block;
  font-weight: inherit;
  letter-spacing: inherit;
  line-height: inherit;
}

/* Cyan — solid fill, slight left-up drift */
.t-cyan > b {
  color: #bdbdbd;
  animation: driftCyan 4.5s ease-in-out 0s infinite alternate;
  filter:
    blur(0px)
    drop-shadow(0 0 8px rgba(255,255,255,.24))
    drop-shadow(0 0 20px rgba(255,255,255,.12));
}

/* Blue — solid fill, slight right-up drift */
.t-blue > b {
  color: #e2e2e2;
  animation: driftBlue 5s ease-in-out 0.6s infinite alternate;
  filter:
    blur(0px)
    drop-shadow(0 0 8px rgba(255,255,255,.28))
    drop-shadow(0 0 20px rgba(255,255,255,.14));
}

/* Pink — solid fill, slight down drift */
.t-pink > b {
  color: #8c8c8c;
  animation: driftPink 5.5s ease-in-out 1.2s infinite alternate;
  filter:
    blur(0px)
    drop-shadow(0 0 8px rgba(255,255,255,.16))
    drop-shadow(0 0 20px rgba(255,255,255,.08));
}

/* White — bright core, reduced opacity */
.t-white > b {
  color: rgba(255,255,255,.72);
  animation: titlePulse 4s ease-in-out 1.2s infinite;
  text-shadow:
    0 0 12px rgba(255,255,255,0.9),
    0 0 30px rgba(255,255,255,.16),
    0 0 60px rgba(255,255,255,.08);
}

/* Each color drifts subtly from center */
@keyframes driftCyan {
  0%, 100% { transform: translate(-6px, -4px); filter: drop-shadow(0 0 8px rgba(255,255,255,.18)); }
  50% { transform: translate(-10px, -7px); filter: drop-shadow(0 0 14px rgba(255,255,255,.28)); }
}

@keyframes driftBlue {
  0%, 100% { transform: translate(5px, -3px); filter: drop-shadow(0 0 8px rgba(255,255,255,.2)); }
  50% { transform: translate(9px, -6px); filter: drop-shadow(0 0 14px rgba(255,255,255,.3)); }
}

@keyframes driftPink {
  0%, 100% { transform: translate(2px, 5px); filter: drop-shadow(0 0 8px rgba(255,255,255,.12)); }
  50% { transform: translate(4px, 9px); filter: drop-shadow(0 0 14px rgba(255,255,255,.2)); }
}

@keyframes acidDrift {
  0%   { filter: blur(3px) brightness(1.4); transform: translate(-5px, -4px); }
  33%  { filter: blur(5px) brightness(1.6); transform: translate(-3px, -6px); }
  66%  { filter: blur(4px) brightness(1.5); transform: translate(-6px, -3px); }
  100% { filter: blur(3px) brightness(1.4); transform: translate(-5px, -4px); }
}

@keyframes titlePulse {
  0%, 100% {
    text-shadow: 0 0 8px rgba(255,255,255,.18), 0 0 22px rgba(255,255,255,.08);
  }
  50% {
    text-shadow: 0 0 12px rgba(255,255,255,.26), 0 0 30px rgba(255,255,255,.12);
  }
}



.hero-sub {
  font-size: clamp(14px, 1.6vw, 16px);
  font-weight: 300;
  letter-spacing: 0.12em;
  color: var(--muted);
  margin-top: 12px;
  margin-bottom: 0;
  opacity: 0;
  animation: aUp 0.9s ease 0.45s forwards;
}

.hero-lower {
  margin-top: 5vh;
}

.strip {
  margin-top: -14px;
}

/* Core Orb */
.core-wrap {
  position: relative;
  width: 220px;
  height: 220px;
  display: flex;
  align-items: center;
  justify-content: center;
  margin: 22px auto 0;
  opacity: 0;
  animation: aIn 1.4s ease 0.7s forwards;
}

.core-svg { position: absolute; inset: 0; }

.cring {
  fill: none;
  stroke: var(--accent);
  stroke-width: 0.5;
  opacity: 0;
}

.cring-1 { animation: sonar 5s ease-out 0.8s infinite; }
.cring-2 { animation: sonar 5s ease-out 1.8s infinite; }
.cring-3 { animation: sonar 5s ease-out 2.8s infinite; }
.cring-4 { animation: sonar 5s ease-out 3.8s infinite; }

@keyframes sonar {
  0%   { transform: scale(0.12); opacity: 0.6; }
  100% { transform: scale(1);   opacity: 0; }
}

.cdot {
  width: 11px;
  height: 11px;
  background: var(--accent);
  border-radius: 50%;
  box-shadow: 0 0 28px var(--accent), 0 0 60px rgba(125,211,252,0.35), 0 0 120px rgba(125,211,252,0.1);
  animation: breathe 3s ease-in-out infinite;
  position: relative;
  z-index: 2;
}

@keyframes breathe {
  0%, 100% { transform: scale(1);    box-shadow: 0 0 24px var(--accent), 0 0 56px rgba(125,211,252,0.35); }
  50%       { transform: scale(1.25); box-shadow: 0 0 40px var(--accent), 0 0 80px rgba(125,211,252,0.4), 0 0 140px rgba(125,211,252,0.12); }
}

/* Hero strip */
.strip {
  display: flex;
  gap: 64px;
  margin-top: 80px;
  opacity: 0;
  animation: aUp 0.9s ease 1s forwards;
}

.strip-item { text-align: center; }

.strip-n {
  font-size: 32px;
  font-weight: 600;
  font-family: var(--mono);
  letter-spacing: -0.03em;
  color: var(--text);
}

.strip-l {
  font-size: 10px;
  font-weight: 500;
  letter-spacing: 0.18em;
  text-transform: uppercase;
  color: var(--muted);
  margin-top: 6px;
}

.strip-sep {
  width: 1px;
  height: 48px;
  background: rgba(255,255,255,0.05);
  align-self: center;
}

/* Scroll hint */
.scroll {
  position: absolute;
  bottom: 40px;
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  opacity: 0;
  animation: aIn 1s ease 1.8s forwards;
}

.scroll-t {
  font-size: 9px;
  letter-spacing: 0.25em;
  text-transform: uppercase;
  color: var(--dim);
}

.scroll-l {
  width: 1px;
  height: 36px;
  background: linear-gradient(to bottom, rgba(255,255,255,0.06), transparent);
  animation: sPulse 2.5s ease-in-out infinite;
}

@keyframes sPulse { 0%, 100% { opacity: 0.3; } 50% { opacity: 0.9; } }

/* ---- FLOWING PATHWAYS — diving into depths ---- */




/* ---- WORKSPACE ---- */
.space {
  min-height: 100vh;
  padding: 80px 0 60px;
  display: flex;
  flex-direction: column;
  justify-content: flex-start;
}

.space-intro {
  text-align: center;
  margin-bottom: 64px;
  opacity: 0;
  animation: aUp 0.9s ease 0.6s forwards;
}

.space-intro h2 {
  font-size: clamp(28px, 4vw, 44px);
  font-weight: 600;
  letter-spacing: -0.04em;
  color: var(--text);
  margin-bottom: 10px;
}

.space-intro p {
  font-size: 15px;
  color: var(--muted);
  font-weight: 300;
}

/* 3-column: Agent | Core | Memory+Activity */
.grid {
  display: grid;
  grid-template-columns: 1fr 280px 1fr;
  gap: 0 28px;
  align-items: start;
}

.g-l { grid-column: 1; grid-row: 1/3; padding-top: 120px; }
.g-c { grid-column: 2; grid-row: 1/3; }
.g-r { grid-column: 3; grid-row: 1/3; padding-top: 120px; }

@media (max-width: 900px) {
  .grid { grid-template-columns: 1fr; }
  .g-l, .g-c, .g-r { grid-column: 1; grid-row: auto; padding-top: 0; }
}

/* Orbitals */
.orb-line { width: 1px; height: 80px; background: linear-gradient(to bottom, rgba(125,211,252,0.22), transparent); margin: 0 auto; }
.orb-dot  { width: 5px; height: 5px; border-radius: 50%; background: var(--accent); opacity: 0.45; box-shadow: 0 0 8px rgba(125,211,252,0.4); margin: 0 auto; }

.core-sm {
  position: relative;
  width: 100px;
  height: 100px;
  display: flex;
  align-items: center;
  justify-content: center;
  margin: 28px auto;
}

/* ---- PILL MODULE ---- */
.pill {
  border: 1px solid rgba(255,255,255,0.05);
  border-radius: 20px;
  padding: 28px 30px;
  margin-bottom: 18px;
  position: relative;
  overflow: hidden;
  transition: border-color 0.35s, transform 0.35s;
}

.pill:hover {
  border-color: rgba(125,211,252,0.12);
  transform: translateY(-2px);
}

.pill-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 24px;
}

.pill-label {
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.22em;
  text-transform: uppercase;
  color: var(--dim);
}

.pill-badge {
  font-size: 10px;
  font-weight: 600;
  color: var(--accent);
  background: rgba(125,211,252,0.06);
  padding: 2px 9px;
  border-radius: 10px;
}

/* ---- AGENTS ---- */
.agent-list { display: flex; flex-direction: column; }

.agent-item {
  padding: 16px 0;
  border-bottom: 1px solid rgba(255,255,255,0.025);
  transition: padding-left 0.25s ease;
  cursor: default;
}

.agent-item:last-child { border-bottom: none; }
.agent-item:hover { padding-left: 8px; }

.agent-top {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 5px;
}

.agent-name {
  font-size: 15px;
  font-weight: 500;
  color: var(--text);
}

.agent-meta {
  display: flex;
  align-items: center;
  gap: 5px;
  margin-left: auto;
}

.agent-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
}

.agent-dot.on  { background: var(--green); box-shadow: 0 0 8px rgba(74,222,128,0.6); animation: pulseG 2s ease-in-out infinite; }
.agent-dot.idle { background: var(--amber); box-shadow: 0 0 6px rgba(245,158,11,0.45); }

@keyframes pulseG {
  0%, 100% { box-shadow: 0 0 6px rgba(74,222,128,0.45); }
  50% { box-shadow: 0 0 16px rgba(74,222,128,0.8), 0 0 4px rgba(74,222,128,0.5); }
}

.agent-slabel {
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.07em;
  text-transform: uppercase;
}

.agent-slabel.on  { color: var(--green); }
.agent-slabel.idle { color: var(--amber); }

.agent-doing {
  font-size: 13px;
  color: var(--muted);
  font-weight: 300;
  font-style: italic;
  padding-left: 17px;
}

.agent-doing::before { content: '— '; color: var(--dim); font-style: normal; }

/* ---- MEMORY OCEAN ---- */
.mem-sea {
  position: relative;
  height: 260px;
  margin-bottom: 24px;
  overflow: hidden;
}

.mem-svg { position: absolute; inset: 0; width: 100%; height: 100%; }

.mpath { fill: none; stroke-width: 0.8; opacity: 0.35; stroke-linecap: round; }
.mp-1 { stroke: rgba(125,211,252,0.55); }
.mp-2 { stroke: rgba(34,211,238,0.55); }
.mp-3 { stroke: rgba(74,222,128,0.55); }
.mp-4 { stroke: rgba(245,158,11,0.55); }
.mp-x { stroke: rgba(125,211,252,0.07); }

.mnode {
  position: absolute;
  width: 13px;
  height: 13px;
  border-radius: 50%;
  cursor: pointer;
  transition: transform 0.3s ease;
}

.mnode:hover { transform: scale(1.7); }

.mnode::after {
  content: attr(data-label);
  position: absolute;
  left: 20px;
  top: 50%;
  transform: translateY(-50%);
  font-size: 11px;
  color: var(--muted);
  white-space: nowrap;
  opacity: 0;
  transition: opacity 0.2s;
  pointer-events: none;
}

.mnode:hover::after { opacity: 1; }

.mn-1 { background: var(--accent); box-shadow: 0 0 20px rgba(125,211,252,0.5); animation: fl1 7s ease-in-out infinite; }
.mn-2 { background: var(--cyan);  box-shadow: 0 0 20px rgba(34,211,238,0.5);  animation: fl2 8s ease-in-out infinite; }
.mn-3 { background: var(--green); box-shadow: 0 0 20px rgba(74,222,128,0.5);  animation: fl3 6s ease-in-out infinite; }
.mn-4 { background: var(--amber);box-shadow: 0 0 20px rgba(245,158,11,0.5);  animation: fl4 9s ease-in-out infinite; }

@keyframes fl1 { 0%,100% { transform:translate(0,0); }    33% { transform:translate(16px,-22px); } 66% { transform:translate(-12px,-14px); } }
@keyframes fl2 { 0%,100% { transform:translate(0,0); }    33% { transform:translate(-18px,-16px); } 66% { transform:translate(12px,-24px); } }
@keyframes fl3 { 0%,100% { transform:translate(0,0); }    33% { transform:translate(14px,-12px); } 66% { transform:translate(-16px,-18px); } }
@keyframes fl4 { 0%,100% { transform:translate(0,0); }    33% { transform:translate(-10px,-26px); } 66% { transform:translate(18px,-14px); } }

.mem-ctr {
  position: absolute;
  left: 50%; top: 50%;
  transform: translate(-50%,-50%);
  width: 9px; height: 9px;
  background: var(--accent);
  border-radius: 50%;
  box-shadow: 0 0 22px rgba(125,211,252,0.5);
}

.mem-cats { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }

.mem-cat {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 12px;
  border-radius: 8px;
  transition: background 0.2s;
}

.mem-cat:hover { background: rgba(255,255,255,0.025); }

.mem-cdot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; }
.mem-clbl { font-size: 12px; color: var(--muted); flex: 1; }
.mem-cn { font-size: 11px; font-family: var(--mono); color: var(--dim); }

/* ---- ACTIVITY ---- */
.act { display: flex; flex-direction: column; }

.act-row {
  display: flex;
  align-items: flex-start;
  gap: 14px;
  padding: 13px 0;
  border-bottom: 1px solid rgba(255,255,255,0.025);
  transition: padding-left 0.2s ease;
}

.act-row:last-child { border-bottom: none; }
.act-row:hover { padding-left: 6px; }

.act-av {
  width: 28px; height: 28px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 12px;
  flex-shrink: 0;
  opacity: 0.6;
}

.act-av-g { background: rgba(74,222,128,0.08); }
.act-av-c { background: rgba(34,211,238,0.08); }
.act-av-a { background: rgba(245,158,11,0.08); }
.act-av-ac { background: rgba(125,211,252,0.08); }

.act-b { flex: 1; }
.act-t { font-size: 13px; color: var(--text); font-weight: 400; line-height: 1.5; }
.act-m { font-size: 11px; color: var(--dim); font-family: var(--mono); margin-top: 3px; }

/* ---- COMMAND (Raycast-style capsule) ---- */
.cmd {
  margin-top: 8px;
  opacity: 0;
  animation: aUp 0.9s ease 0.5s forwards;
}

.cmd-field {
  display: flex;
  align-items: center;
  gap: 14px;
  background: rgba(255,255,255,0.025);
  border: 1px solid rgba(255,255,255,0.07);
  border-radius: 16px;
  padding: 16px 22px;
  transition: all 0.3s ease;
  cursor: text;
}

.cmd-field:focus-within {
  border-color: rgba(125,211,252,0.25);
  background: rgba(125,211,252,0.03);
  box-shadow: 0 0 0 3px rgba(125,211,252,0.04), 0 8px 32px rgba(0,0,0,0.3);
}

.cmd-icon {
  font-size: 22px;
  color: var(--accent);
  opacity: 0.6;
  flex-shrink: 0;
  line-height: 1;
}

.cmd-input {
  flex: 1;
  background: transparent;
  border: none;
  outline: none;
  font-family: var(--ff);
  font-size: 15px;
  font-weight: 300;
  color: var(--text);
  caret-color: var(--accent);
}

.cmd-input::placeholder { color: var(--dim); }

.cmd-hints {
  display: flex;
  gap: 20px;
  margin-top: 14px;
  padding: 0 4px;
}

.cmd-h { display: flex; align-items: center; gap: 6px; font-size: 11px; color: var(--dim); }

.cmd-h kbd {
  font-family: var(--mono);
  font-size: 10px;
  padding: 2px 6px;
  background: rgba(255,255,255,0.04);
  border: 1px solid rgba(255,255,255,0.06);
  border-radius: 4px;
  color: var(--muted);
}

/* ---- STATUS BAR ---- */
.sbar {
  position: fixed;
  bottom: 0; left: 0; right: 0;
  padding: 14px 56px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  z-index: 100;
  background: linear-gradient(to top, var(--bg), transparent);
}

.sbar-l { display: flex; align-items: center; gap: 28px; }

.sbar-i { display: flex; align-items: center; gap: 7px; font-size: 12px; color: var(--dim); }

.sbar-pip { width: 6px; height: 6px; border-radius: 50%; }
.sbar-pip.l  { background: var(--green); box-shadow: 0 0 6px rgba(74,222,128,0.6); }
.sbar-pip.d  { background: #f87171; }
.sbar-pip.n  { background: var(--dim); }

.sbar-r { font-size: 11px; font-family: var(--mono); color: var(--dim); }

/* ---- ANIMATIONS ---- */
@keyframes aUp  { from { opacity:0; transform:translateY(30px); } to { opacity:1; transform:translateY(0); } }
@keyframes aIn { from { opacity:0; } to { opacity:1; } }

.a0 { opacity:0; animation: aUp 0.8s ease 0.05s forwards; }
.a1 { opacity:0; animation: aUp 0.8s ease 0.15s forwards; }
.a2 { opacity:0; animation: aUp 0.8s ease 0.25s forwards; }
.a3 { opacity:0; animation: aUp 0.8s ease 0.35s forwards; }
.a4 { opacity:0; animation: aUp 0.8s ease 0.45s forwards; }

/* ---- Refined surface system ---- */
body {
  background:
    radial-gradient(circle at 50% -10%, rgba(125,211,252,.11), transparent 34%),
    var(--bg);
}

body::after {
  content: '';
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: 0;
  opacity: .34;
  background-image:
    linear-gradient(rgba(125,211,252,.035) 1px, transparent 1px),
    linear-gradient(90deg, rgba(125,211,252,.035) 1px, transparent 1px);
  background-size: 44px 44px;
  mask-image: linear-gradient(to bottom, black, transparent 80%);
}

.wrap { max-width: 1280px; padding-left: 48px; padding-right: 48px; }
.hero { padding-top: 8vh; overflow: visible; }
.hero-eyebrow { display: inline-flex; align-items: center; gap: 10px; color: var(--accent); font-size: 10px; letter-spacing: .28em; margin-top: 0; margin-bottom: 14px; }
.hero-eyebrow::before { content: ''; width: 28px; height: 1px; background: var(--accent); box-shadow: 0 0 12px var(--accent); }
.hero-title { text-shadow: 0 18px 60px rgba(0,0,0,.28); }
.hero-sub { max-width: 420px; margin: 12px auto 0; letter-spacing: .18em; }

/* The former four animated title layers occasionally read as overlapping glyphs. */
.hero-title { min-height: .92em; }
.hero-word {
  display: block;
  color: #eaf7ff;
  text-shadow: 3px 0 0 rgba(34,211,238,.58), -3px 0 0 rgba(244,114,182,.38), 0 0 26px rgba(125,211,252,.72), 0 0 70px rgba(125,211,252,.22);
  animation: titlePulse 5s ease-in-out infinite;
}

.hero-identity {
  width: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  overflow: visible;
  max-height: 900px;
  opacity: 1;
  transform: translateY(0);
  transition: max-height 1.05s cubic-bezier(.65,0,.35,1), opacity .55s ease, transform 1.05s cubic-bezier(.65,0,.35,1);
}

.hero-chat {
  width: min(720px, 100%);
  margin-top: 18px;
  position: relative;
  z-index: 4;
}

.conversation-page { display: none; align-items: center; justify-content: center; padding: 72px 32px 96px; }
body.chat-mode .conversation-page { display: flex; }
.conversation-wrapper { width: min(720px, 100%); display: flex; flex-direction: column; gap: 10px; }
.conversation-shell { width: 100%; height: min(72vh, 680px); display: flex; flex-direction: column; position: relative; padding: 28px 30px 24px; border: 1px solid rgba(125,211,252,.18); background: linear-gradient(145deg, rgba(125,211,252,.055), rgba(255,255,255,.018) 45%, rgba(255,255,255,.006)); box-shadow: 0 28px 90px rgba(0,0,0,.28), inset 0 1px 0 rgba(255,255,255,.05); opacity: 0; transform: translateY(22px); transition: opacity .7s ease, transform .9s cubic-bezier(.2,.8,.2,1); }
body.chat-mode .conversation-shell { opacity: 1; transform: translateY(0); }
.conversation-label { display: flex; justify-content: space-between; align-items: center; padding-bottom: 14px; border-bottom: 1px solid rgba(255,255,255,.09); color: var(--dim); font: 10px var(--mono); letter-spacing: .16em; text-transform: uppercase; }
.conversation-label strong { color: var(--accent); font-weight: 400; }
.conversation-actions { display: flex; align-items: center; gap: 10px; }
.conversation-shell .chat-thread { flex: 1; min-height: 0; max-height: none; margin: 18px 0; padding: 4px 3px; overflow-y: auto; opacity: 1; scrollbar-width: thin; scrollbar-color: rgba(125,211,252,.3) transparent; }
.conversation-shell .chat-close { top: 22px; right: 26px; opacity: 1; pointer-events: auto; }
.conversation-shell .cmd { flex: 0 0 auto; margin-top: 0; opacity: 1; animation: none; }
.conversation-shell .cmd-hints { display: none; }
.conversation-shell .cmd-field { background: rgba(5,10,20,.62); }
.conversation-page .dashboard-auth-bar { opacity: 0; transform: translateY(8px); transition: opacity .6s ease .1s, transform .7s cubic-bezier(.2,.8,.2,1) .1s; }
body.chat-mode .dashboard-auth-bar { opacity: 1; transform: translateY(0); }
.dashboard-auth-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 7px; padding: 8px 12px; border: 1px solid rgba(125,211,252,.14); border-radius: 5px; background: rgba(5,10,20,.35); backdrop-filter: blur(12px); font-size: 10px; }
.dashboard-auth-bar input { flex: 1 1 180px; min-width: 0; padding: 5px 8px; border: 1px solid rgba(125,211,252,.16); border-radius: 3px; background: rgba(5,10,20,.3); color: var(--muted); font: inherit; }
.dashboard-auth-bar input::placeholder { color: var(--dim); opacity: .7; }
.dashboard-auth-bar button { flex: none; padding: 5px 10px; border: 1px solid rgba(125,211,252,.26); border-radius: 3px; background: rgba(125,211,252,.08); color: var(--accent); font: inherit; cursor: pointer; transition: border-color .2s, background .2s; }
.dashboard-auth-bar button:hover { border-color: rgba(125,211,252,.5); background: rgba(125,211,252,.15); }
.dashboard-auth-bar span { flex: none; color: var(--dim); font-size: 9px; }

body[data-theme="carapace-prime"] .conversation-shell,
body:not([data-theme]) .conversation-shell { border: 0; background: transparent; box-shadow: none; }
body[data-theme="carapace-prime"] .conversation-shell::before,
body:not([data-theme]) .conversation-shell::before {
  content: '';
  position: absolute;
  inset: 0;
  z-index: 0;
  pointer-events: none;
  background:
    linear-gradient(rgba(255,255,255,.62), rgba(255,255,255,.62)) left top / 28px 1px no-repeat,
    linear-gradient(rgba(255,255,255,.62), rgba(255,255,255,.62)) left top / 1px 28px no-repeat,
    linear-gradient(rgba(255,255,255,.62), rgba(255,255,255,.62)) right top / 28px 1px no-repeat,
    linear-gradient(rgba(255,255,255,.62), rgba(255,255,255,.62)) right top / 1px 28px no-repeat,
    linear-gradient(rgba(255,255,255,.62), rgba(255,255,255,.62)) left bottom / 28px 1px no-repeat,
    linear-gradient(rgba(255,255,255,.62), rgba(255,255,255,.62)) left bottom / 1px 28px no-repeat,
    linear-gradient(rgba(255,255,255,.62), rgba(255,255,255,.62)) right bottom / 28px 1px no-repeat,
    linear-gradient(rgba(255,255,255,.62), rgba(255,255,255,.62)) right bottom / 1px 28px no-repeat;
}
body[data-theme="carapace-prime"] .conversation-shell > :not(.chat-close),
body:not([data-theme]) .conversation-shell > :not(.chat-close) { position: relative; z-index: 1; }
body[data-theme="carapace-prime"] .conversation-shell .chat-close,
body:not([data-theme]) .conversation-shell .chat-close { z-index: 2; }
body[data-theme="carapace-prime"] .conversation-shell .cmd-field,
body:not([data-theme]) .conversation-shell .cmd-field {
  border: 0;
  border-radius: 0;
  background-color: transparent;
  background-image:
    linear-gradient(rgba(255,255,255,.55), rgba(255,255,255,.55)),
    linear-gradient(rgba(255,255,255,.55), rgba(255,255,255,.55)),
    linear-gradient(rgba(255,255,255,.55), rgba(255,255,255,.55)),
    linear-gradient(rgba(255,255,255,.55), rgba(255,255,255,.55)),
    linear-gradient(rgba(255,255,255,.55), rgba(255,255,255,.55));
  background-position: left top, left top, right top, right top, left bottom;
  background-size: 18px 1px, 1px 12px, 18px 1px, 1px 12px, 100% 1px;
  background-repeat: no-repeat;
  box-shadow: none;
}
body[data-theme="carapace-prime"] .conversation-shell .cmd-field:focus-within,
body:not([data-theme]) .conversation-shell .cmd-field:focus-within { background-color: rgba(255,255,255,.025); filter: brightness(1.25); box-shadow: none; }

/* ---- Carapace Prime: strip all blue tints to pure grayscale ---- */
body[data-theme="carapace-prime"] .cmd-field:focus-within,
body:not([data-theme]) .cmd-field:focus-within {
  border-color: rgba(255,255,255,.18);
  background: rgba(255,255,255,.022);
  box-shadow: none;
}
body[data-theme="carapace-prime"] .conversation-shell .chat-thread,
body:not([data-theme]) .conversation-shell .chat-thread {
  scrollbar-color: rgba(255,255,255,.18) transparent;
}
body[data-theme="carapace-prime"] .conversation-shell .chat-thread::-webkit-scrollbar-thumb,
body:not([data-theme]) .conversation-shell .chat-thread::-webkit-scrollbar-thumb {
  background: rgba(255,255,255,.14);
  border-radius: 0;
}
body[data-theme="carapace-prime"] .conversation-shell .chat-thread::-webkit-scrollbar-track,
body:not([data-theme]) .conversation-shell .chat-thread::-webkit-scrollbar-track {
  background: transparent;
}
body[data-theme="carapace-prime"] .conversation-collapse,
body:not([data-theme]) .conversation-collapse {
  border-color: rgba(255,255,255,.16);
  background: transparent;
  color: var(--muted);
}
body[data-theme="carapace-prime"] .conversation-collapse:hover,
body:not([data-theme]) .conversation-collapse:hover {
  border-color: rgba(255,255,255,.38);
  color: var(--text);
  background: rgba(255,255,255,.04);
}
body[data-theme="carapace-prime"] .focus-panel,
body:not([data-theme]) .focus-panel {
  border: 1px solid rgba(255,255,255,.1);
  background: transparent;
  box-shadow: none;
}
body[data-theme="carapace-prime"] .focus-state,
body:not([data-theme]) .focus-state {
  border-color: rgba(255,255,255,.16);
  color: var(--text);
}
body[data-theme="carapace-prime"] .focus-state.thinking,
body:not([data-theme]) .focus-state.thinking,
body[data-theme="carapace-prime"] .focus-state.cognition,
body:not([data-theme]) .focus-state.cognition,
body[data-theme="carapace-prime"] .focus-state.acting,
body:not([data-theme]) .focus-state.acting,
body[data-theme="carapace-prime"] .focus-state.waiting,
body:not([data-theme]) .focus-state.waiting {
  border-color: rgba(255,255,255,.28);
  color: var(--text);
}
body[data-theme="carapace-prime"] .budget-ring,
body:not([data-theme]) .budget-ring {
  border-color: rgba(255,255,255,.14);
  border-right-color: var(--text);
  color: var(--text);
}

/* ══════════════════════════════════════════════
   Carapace Prime — comprehensive monochrome polish
   All rules scoped to [data-theme="carapace-prime"]
   or body:not([data-theme]) to avoid bleeding
   into Underwater or future themes.
   ══════════════════════════════════════════════ */

/* Core orb — white sonar rings, white dot, no cyan glow */
body[data-theme="carapace-prime"] .cdot,
body:not([data-theme]) .cdot {
  box-shadow: 0 0 22px rgba(255,255,255,.55), 0 0 56px rgba(255,255,255,.12);
}
body[data-theme="carapace-prime"] .cring,
body:not([data-theme]) .cring { stroke: rgba(255,255,255,.7); }
body[data-theme="carapace-prime"] .orb-line,
body:not([data-theme]) .orb-line {
  background: linear-gradient(to bottom, rgba(255,255,255,.14), transparent);
}
body[data-theme="carapace-prime"] .orb-dot,
body:not([data-theme]) .orb-dot {
  background: rgba(255,255,255,.5);
  box-shadow: none;
}

/* Pill cards — no gradient fill, no cyan shimmer */
body[data-theme="carapace-prime"] .pill,
body:not([data-theme]) .pill {
  background: transparent;
  border-color: rgba(255,255,255,.09);
  box-shadow: none;
  backdrop-filter: none;
}
body[data-theme="carapace-prime"] .pill::before,
body:not([data-theme]) .pill::before { display: none; }
body[data-theme="carapace-prime"] .pill:hover,
body:not([data-theme]) .pill:hover {
  border-color: rgba(255,255,255,.2);
  box-shadow: none;
}
body[data-theme="carapace-prime"] .pill-badge,
body:not([data-theme]) .pill-badge {
  background: transparent;
  border: 1px solid rgba(255,255,255,.14);
  color: var(--muted);
}

/* Strip stat bar — transparent, no blur */
body[data-theme="carapace-prime"] .strip,
body:not([data-theme]) .strip {
  background: transparent;
  box-shadow: none;
  backdrop-filter: none;
  border-color: rgba(255,255,255,.07);
}

/* Cmd field — dark fill, white border, no cyan on focus */
body[data-theme="carapace-prime"] .cmd-field,
body:not([data-theme]) .cmd-field {
  background: rgba(0,0,0,.38);
  border-color: rgba(255,255,255,.1);
  box-shadow: none;
  border-radius: 0;
}
body[data-theme="carapace-prime"] .cmd-field:focus-within,
body:not([data-theme]) .cmd-field:focus-within {
  border-color: rgba(255,255,255,.26);
  background: rgba(255,255,255,.018);
  box-shadow: none;
  filter: none;
}

/* Chat messages — user bubble white/faint, carapace transparent */
body[data-theme="carapace-prime"] .chat-msg.user,
body:not([data-theme]) .chat-msg.user {
  background: rgba(255,255,255,.08);
  border-color: rgba(255,255,255,.18);
}
body[data-theme="carapace-prime"] .chat-msg.carapace,
body:not([data-theme]) .chat-msg.carapace {
  background: transparent;
  border-color: rgba(255,255,255,.07);
}

/* Chat scroll */
body[data-theme="carapace-prime"] body.chat-mode .chat-thread,
body:not([data-theme]) body.chat-mode .chat-thread {
  scrollbar-color: rgba(255,255,255,.14) transparent;
}

/* Agent dots — white pulse instead of green/amber */
body[data-theme="carapace-prime"] .agent-dot.on,
body:not([data-theme]) .agent-dot.on {
  background: rgba(255,255,255,.88);
  box-shadow: 0 0 7px rgba(255,255,255,.5);
  animation: monoAgentPulse 2.5s ease-in-out infinite;
}
body[data-theme="carapace-prime"] .agent-dot.idle,
body:not([data-theme]) .agent-dot.idle {
  background: rgba(255,255,255,.32);
  box-shadow: none;
}
body[data-theme="carapace-prime"] .agent-slabel.on,
body:not([data-theme]) .agent-slabel.on { color: var(--text); }
body[data-theme="carapace-prime"] .agent-slabel.idle,
body:not([data-theme]) .agent-slabel.idle { color: var(--muted); }

@keyframes monoAgentPulse {
  0%, 100% { box-shadow: 0 0 5px rgba(255,255,255,.35); }
  50%       { box-shadow: 0 0 13px rgba(255,255,255,.65); }
}

/* Activity avatars — no colored bg */
body[data-theme="carapace-prime"] .act-av-g,
body[data-theme="carapace-prime"] .act-av-c,
body[data-theme="carapace-prime"] .act-av-a,
body[data-theme="carapace-prime"] .act-av-ac,
body:not([data-theme]) .act-av-g,
body:not([data-theme]) .act-av-c,
body:not([data-theme]) .act-av-a,
body:not([data-theme]) .act-av-ac {
  background: rgba(255,255,255,.04);
}

/* Memory ocean — white/grey paths and nodes */
body[data-theme="carapace-prime"] .mp-1,
body[data-theme="carapace-prime"] .mp-2,
body[data-theme="carapace-prime"] .mp-3,
body[data-theme="carapace-prime"] .mp-4,
body:not([data-theme]) .mp-1,
body:not([data-theme]) .mp-2,
body:not([data-theme]) .mp-3,
body:not([data-theme]) .mp-4 { stroke: rgba(255,255,255,.28); }
body[data-theme="carapace-prime"] .mp-x,
body:not([data-theme]) .mp-x  { stroke: rgba(255,255,255,.05); }

body[data-theme="carapace-prime"] .mn-1,
body[data-theme="carapace-prime"] .mn-2,
body[data-theme="carapace-prime"] .mn-3,
body[data-theme="carapace-prime"] .mn-4,
body:not([data-theme]) .mn-1,
body:not([data-theme]) .mn-2,
body:not([data-theme]) .mn-3,
body:not([data-theme]) .mn-4 {
  background: rgba(255,255,255,.72);
  box-shadow: 0 0 10px rgba(255,255,255,.28);
}
body[data-theme="carapace-prime"] .mem-ctr,
body:not([data-theme]) .mem-ctr {
  background: rgba(255,255,255,.88);
  box-shadow: 0 0 16px rgba(255,255,255,.32);
}

/* Status bar — fully transparent */
body[data-theme="carapace-prime"] .sbar,
body:not([data-theme]) .sbar {
  background: transparent;
  backdrop-filter: none;
  border-top-color: rgba(255,255,255,.07);
}

.hero-chat .cmd { opacity: 1; animation: none; }

.chat-thread {
  display: flex;
  flex-direction: column;
  gap: 12px;
  max-height: 0;
  margin: 0 auto;
  overflow: hidden;
  opacity: 0;
  padding: 0 2px;
  transition: max-height 1.05s cubic-bezier(.2,.8,.2,1), opacity .5s ease, margin .8s ease, padding .8s ease;
}

.chat-msg {
  width: fit-content;
  max-width: min(88%, 560px);
  padding: 12px 15px;
  border: 1px solid rgba(255,255,255,.09);
  border-radius: 12px;
  color: var(--text);
  font-size: 14px;
  line-height: 1.65;
  white-space: pre-wrap;
  text-align: left;
  box-shadow: 0 12px 26px rgba(0,0,0,.14);
  animation: chatIn .45s cubic-bezier(.2,.8,.2,1) both;
}

.chat-msg.user { align-self: flex-end; background: rgba(125,211,252,.13); border-color: rgba(125,211,252,.25); }
.chat-msg.carapace { align-self: flex-start; background: rgba(255,255,255,.045); }
.chat-msg.pending { color: var(--muted); font-family: var(--mono); font-size: 11px; }
@keyframes chatIn { from { opacity: 0; transform: translateY(12px) scale(.98); } to { opacity: 1; transform: translateY(0) scale(1); } }

.chat-close {
  position: absolute;
  top: 12px;
  right: 12px;
  width: 28px;
  height: 28px;
  border: 1px solid rgba(255,255,255,.09);
  border-radius: 8px;
  background: rgba(255,255,255,.04);
  color: var(--muted);
  font-size: 18px;
  line-height: 1;
  cursor: pointer;
  opacity: 0;
  pointer-events: none;
  transition: opacity .35s ease, background .2s ease, color .2s ease;
}
.chat-close:hover { color: var(--text); background: rgba(255,255,255,.1); }

/* Chat is a fixed workspace. The transcript owns the available middle space
   while the composer stays visible, and wheel input keeps the page snap model. */
body.chat-mode .snap-viewport { overflow: hidden; }
body.chat-mode .hero { min-height: calc(100vh - 58px); height: calc(100vh - 58px); padding-top: 5vh; padding-bottom: 22px; }
body.chat-mode .hero-identity { max-height: 0; opacity: 0; transform: translateY(-28px); pointer-events: none; overflow: hidden; }
body.chat-mode .hero-identity .scroll { opacity: 0; visibility: hidden; }
body.chat-mode .hero-chat { display: flex; flex: 1; min-height: 0; flex-direction: column; margin-top: 0; }
body.chat-mode .chat-thread { flex: 1; min-height: 0; max-height: none; margin: 0 0 16px; padding: 40px 2px 6px; overflow-y: auto; overscroll-behavior: contain; opacity: 1; scrollbar-width: thin; scrollbar-color: rgba(125,211,252,.3) transparent; }
body.chat-mode .chat-close { opacity: 1; pointer-events: auto; }
body.chat-mode .cmd { flex: 0 0 auto; margin-top: 0; animation: none; opacity: 1; }
body.chat-mode .snap-viewport { overflow: hidden; }
body.chat-mode .hero-identity { max-height: 900px; opacity: 1; transform: none; pointer-events: auto; }
body.chat-mode .hero { min-height: 100vh; height: 100vh; padding-top: 8vh; }
body.chat-mode .hero-chat { display: block; margin-top: 18px; }
body.chat-mode .hero-chat .cmd { display: none; }
body.chat-mode .conversation-page { pointer-events: auto; }

.strip {
  gap: 0;
  padding: 14px 16px;
  border: 1px solid rgba(255,255,255,.08);
  border-radius: 18px;
  background: rgba(10, 16, 29, .52);
  box-shadow: 0 16px 50px rgba(0,0,0,.2), inset 0 1px 0 rgba(255,255,255,.05);
  backdrop-filter: blur(16px);
}
.strip-item { min-width: 122px; padding: 0 18px; }
.strip-n { font-size: 25px; }
.strip-l { font-size: 9px; color: var(--dim); }
.strip-sep { height: 34px; background: rgba(255,255,255,.1); }

.space { padding-top: 100px; }
.space-intro { margin-bottom: 48px; }
.space-intro h2 { letter-spacing: -.035em; }
.space-intro p { color: var(--muted); }
.grid { gap: 0 36px; }

.pill {
  border-color: rgba(255,255,255,.085);
  border-radius: 16px;
  padding: 24px 24px;
  background: linear-gradient(145deg, rgba(255,255,255,.055), rgba(255,255,255,.018));
  box-shadow: 0 18px 44px rgba(0,0,0,.16), inset 0 1px 0 rgba(255,255,255,.04);
  backdrop-filter: blur(14px);
}
.pill::before {
  content: '';
  position: absolute;
  top: 0; left: 24px; right: 24px;
  height: 1px;
  background: linear-gradient(90deg, transparent, rgba(125,211,252,.45), transparent);
  opacity: .65;
}
.pill:hover { border-color: rgba(125,211,252,.26); box-shadow: 0 20px 50px rgba(0,0,0,.24), 0 0 0 1px rgba(125,211,252,.05); }
.pill-head { margin-bottom: 18px; }
.pill-label { color: var(--muted); font-size: 10px; letter-spacing: .18em; }
.pill-badge { border: 1px solid rgba(125,211,252,.15); }

.agent-item { padding: 14px 0; }
.agent-name { font-size: 14px; }
.agent-doing { font-size: 12px; }
.mem-sea { height: 220px; margin-bottom: 16px; }
.mem-cat { padding: 8px 9px; }
.act-row { padding: 11px 0; }
.act-av { width: 26px; height: 26px; border: 1px solid rgba(255,255,255,.08); }

.cmd { margin-top: 28px; }
.cmd-field { border-radius: 14px; padding: 15px 18px; background: rgba(5,10,20,.6); border-color: rgba(255,255,255,.11); box-shadow: inset 0 1px 0 rgba(255,255,255,.04); }
.cmd-field:focus-within { border-color: rgba(125,211,252,.48); box-shadow: 0 0 0 4px rgba(125,211,252,.08), 0 16px 40px rgba(0,0,0,.25); }
.cmd-icon { font-size: 18px; }

.sbar { padding: 12px 48px; border-top: 1px solid rgba(255,255,255,.06); background: rgba(7,11,20,.72); backdrop-filter: blur(16px); }
.sbar-i { font-size: 11px; }
.sbar-r { font-size: 10px; }

@media (max-width: 900px) {
  .wrap { padding-left: 24px; padding-right: 24px; }
  .hero { padding-top: 13vh; }
  .hero-title { font-size: clamp(72px, 20vw, 130px); }
  .core-wrap { transform: scale(.82); margin-top: 32px; margin-bottom: -22px; }
  body.chat-mode .hero { padding-top: 7vh; }
  .strip-item { min-width: 92px; padding: 0 10px; }
  .strip-n { font-size: 20px; }
  .space { padding-top: 72px; padding-bottom: 100px; }
  .grid { gap: 18px; }
  .g-l, .g-c, .g-r { padding-top: 0; }
  .g-c { order: -1; }
  .core-sm { margin: 4px auto 18px; }
  .orb-line { height: 24px; }
  .mem-sea { height: 190px; }
  .sbar { padding: 10px 20px; }
  .sbar-l { gap: 12px; }
  .sbar-i { font-size: 10px; }
  .sbar-i:nth-child(3) { display: none; }
  .sbar-r { display: none; }
}

@media (max-width: 560px) {
  .hero { padding-top: 12vh; }
  .hero-eyebrow { font-size: 8px; letter-spacing: .2em; }
  .hero-sub { font-size: 12px; }
  .hero-lower { margin-top: 9vh; }
  .strip { width: 100%; justify-content: space-between; }
  .strip-item { min-width: 0; flex: 1; padding: 0 7px; }
  .strip-n { font-size: 17px; }
  .strip-l { font-size: 8px; letter-spacing: .1em; }
  .strip-sep { height: 28px; }
  .space-intro h2 { font-size: 28px; }
  .space-intro p { font-size: 13px; line-height: 1.5; }
  .pill { padding: 20px 18px; }
  .cmd-hints { gap: 10px; flex-wrap: wrap; }
  .chat-msg { max-width: 92%; font-size: 13px; }
  body.chat-mode .hero { padding-top: 5vh; }
}

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation-duration: .01ms !important; animation-iteration-count: 1 !important; scroll-behavior: auto !important; }
}

/* ---- Frameless runtime surface ---- */
.space-intro { text-align: left; max-width: 720px; margin-left: auto; margin-right: auto; }
.space-kicker { margin-bottom: 14px; color: var(--accent); font-family: var(--mono); font-size: 10px; letter-spacing: .18em; }
.space-intro h2 { font-size: clamp(30px, 4vw, 50px); }
.space-intro p { max-width: 48ch; }
.grid { grid-template-columns: minmax(0, 1fr) 300px minmax(0, 1.1fr); gap: 0 52px; }

.pill {
  border: 0;
  border-radius: 0;
  padding: 0 0 28px;
  background: transparent;
  box-shadow: none;
  backdrop-filter: none;
  border-bottom: 1px solid rgba(255,255,255,.12);
}
.pill::before { display: none; }
.pill:hover { transform: none; border-color: rgba(255,255,255,.28); box-shadow: none; }
.pill-head { padding-bottom: 14px; margin-bottom: 0; border-bottom: 1px solid rgba(255,255,255,.08); }
.pill-label { color: var(--muted); font-size: 10px; letter-spacing: .16em; }
.pill-badge { background: transparent; border: 0; padding: 2px 0; color: var(--accent); font-family: var(--mono); }
.agent-item { padding: 18px 0; border-bottom-color: rgba(255,255,255,.08); }
.agent-item:hover { padding-left: 0; }
.mem-sea { margin-top: 14px; border-bottom: 1px solid rgba(255,255,255,.08); }
.mem-cat { border-bottom: 1px solid rgba(255,255,255,.06); border-radius: 0; padding: 11px 0; }
.mem-cat:hover { background: transparent; }
.act-row { border-bottom-color: rgba(255,255,255,.08); }
.act-row:hover { padding-left: 0; }
.act-av { border-radius: 6px; }
.g-l, .g-r { padding-top: 72px; }
.g-c { display: flex; flex-direction: column; align-items: center; min-height: 480px; padding-top: 0; }
.g-c .orb-line { flex: 0 0 auto; }
.core-caption { margin-top: 14px; color: var(--text); font-size: 11px; letter-spacing: .16em; text-transform: uppercase; text-align: center; }
.runtime-pipeline { width: 100%; display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 7px; margin-top: 22px; color: var(--muted); font-family: var(--mono); font-size: 9px; letter-spacing: .05em; text-align: center; }
.runtime-pipeline span { color: var(--text); }
.runtime-pipeline i { color: var(--accent); font-style: normal; opacity: .7; }
.runtime-meta { display: flex; justify-content: center; gap: 18px; margin-top: 15px; color: var(--dim); font-family: var(--mono); font-size: 9px; }
.runtime-meta span { white-space: nowrap; }
.hero-chat .cmd-field { border-radius: 0; border-width: 0 0 1px; border-color: rgba(255,255,255,.16); background: transparent; box-shadow: none; padding-left: 0; padding-right: 0; }
.hero-chat .cmd-field:focus-within { border-color: var(--accent); box-shadow: 0 8px 28px rgba(125,211,252,.08); }
.hero-chat .cmd-hints { padding-left: 0; }

@media (max-width: 900px) {
  .space-intro { text-align: center; }
  .grid { grid-template-columns: 1fr; gap: 42px; }
  .g-l, .g-r { padding-top: 0; }
  .g-c { min-height: 290px; order: -1; }
  .runtime-pipeline { max-width: 340px; }
}

/* ---- Dashboard V2: runtime observatory ---- */
body { background: #050505; }
body[data-theme="underwater"] { background: #060910; }
body[data-theme="underwater"]::after { display: none; }
body[data-theme="underwater"] .scanlines { opacity: .2; }
body[data-theme="underwater"] .ambient::after {
  background: radial-gradient(ellipse at 82% 88%, rgba(34,111,180,.045) 0%, rgba(20,80,140,.022) 40%, transparent 68%);
}
.snap-viewport { position: fixed; inset: 0; min-height: 100vh; overflow: hidden; padding: 0 0 58px; }
.page { min-height: 100vh; }
.runtime-dashboard { width: min(1440px, calc(100% - 64px)); margin: 0 auto; }
.page:nth-child(3) .runtime-dashboard { padding-top: 92px; }
.runtime-grid { display: grid; grid-template-columns: minmax(200px, 3fr) minmax(440px, 6fr) minmax(200px, 3fr); gap: 36px; align-items: stretch; }
.source-panel, .memory-panel { padding-top: 12px; border-top: 1px solid rgba(255,255,255,.14); }
.panel-head, .focus-head { display: flex; align-items: center; justify-content: space-between; color: var(--muted); font-family: var(--mono); font-size: 10px; letter-spacing: .12em; text-transform: uppercase; }
.panel-head b { color: var(--text); font-size: 10px; font-weight: 400; }
.agent-list { margin-top: 16px; }
.agent-item { padding: 14px 0; border-bottom: 1px solid rgba(255,255,255,.08); }
.agent-top { gap: 8px; margin: 0; }
.agent-dot { width: 6px; height: 6px; }
.agent-name { color: var(--text); font-family: var(--mono); font-size: 12px; }
.agent-facts { display: flex; justify-content: space-between; gap: 8px; margin-top: 8px; color: var(--dim); font-size: 10px; }

.focus-panel { min-height: 512px; padding: 22px 26px 18px; border: 1px solid rgba(125,211,252,.22); background: linear-gradient(145deg, rgba(125,211,252,.075), rgba(255,255,255,.018) 45%, rgba(255,255,255,.005)); box-shadow: 0 20px 70px rgba(0,0,0,.24), inset 0 1px 0 rgba(255,255,255,.06); }
.focus-head { padding-bottom: 18px; border-bottom: 1px solid rgba(255,255,255,.1); }
.focus-state { padding: 4px 8px; color: var(--accent); border: 1px solid rgba(125,211,252,.25); font-size: 9px; }
.focus-state.thinking, .focus-state.cognition, .focus-state.acting, .focus-state.waiting { color: var(--accent); border-color: rgba(255,255,255,.28); }
.focus-body { padding: 32px 0 22px; }
.focus-status { display: flex; align-items: center; gap: 10px; color: var(--text); font-family: var(--mono); font-size: 28px; letter-spacing: .02em; }
.focus-pulse { width: 9px; height: 9px; background: var(--accent); box-shadow: 0 0 16px var(--accent); border-radius: 50%; animation: focusPulse 2s ease-in-out infinite; }
@keyframes focusPulse { 50% { opacity: .35; transform: scale(.72); } }
.focus-body p { max-width: 54ch; margin: 16px 0 26px; color: var(--muted); font-size: 14px; line-height: 1.65; }
.focus-facts { display: grid; grid-template-columns: 1.2fr 1.2fr .7fr; border-top: 1px solid rgba(255,255,255,.1); border-bottom: 1px solid rgba(255,255,255,.1); }
.focus-facts > div { min-width: 0; padding: 13px 14px 13px 0; }
.focus-facts > div + div { padding-left: 14px; border-left: 1px solid rgba(255,255,255,.1); }
.focus-facts span, .focus-budget span, .memory-stats span { display: block; color: var(--dim); font-size: 9px; letter-spacing: .1em; text-transform: uppercase; }
.focus-facts strong { display: block; overflow: hidden; margin-top: 7px; color: var(--text); font-family: var(--mono); font-size: 11px; font-weight: 400; text-overflow: ellipsis; white-space: nowrap; }
.focus-budget { display: flex; align-items: center; gap: 12px; margin-top: 18px; }
.focus-budget strong { display: block; margin-top: 5px; color: var(--muted); font-family: var(--mono); font-size: 10px; font-weight: 400; }
.budget-ring { display: grid; width: 38px; height: 38px; place-items: center; border: 2px solid rgba(125,211,252,.25); border-right-color: var(--accent); border-radius: 50%; color: var(--accent); font-family: var(--mono); font-size: 10px; }
.timeline-head { padding-top: 16px; color: var(--muted); font-family: var(--mono); font-size: 9px; letter-spacing: .12em; text-transform: uppercase; }
.focus-timeline { margin-top: 10px; border-top: 1px solid rgba(255,255,255,.08); }
.timeline-row { display: grid; grid-template-columns: 64px 1fr auto; gap: 10px; padding: 9px 0; border-bottom: 1px solid rgba(255,255,255,.06); font-size: 11px; }
.timeline-row time, .timeline-row small { color: var(--dim); font-family: var(--mono); font-size: 9px; }
.timeline-row span { color: var(--text); }
.timeline-empty { padding: 16px 0; color: var(--dim); font-family: var(--mono); font-size: 10px; }

.library-tabs { display: grid; grid-template-columns: 1fr 1fr; gap: 4px; margin: 15px 0 10px; padding: 3px; border: 1px solid rgba(255,255,255,.08); border-radius: 8px; background: rgba(255,255,255,.025); }
.library-tab { padding: 8px 5px; border: 0; border-radius: 5px; background: transparent; color: var(--dim); font: 10px var(--mono); cursor: pointer; }
.library-tab.active { background: rgba(125,211,252,.1); color: var(--accent); }
.library-list { min-height: 190px; max-height: 290px; overflow: auto; }
.library-row { display: grid; grid-template-columns: 1fr auto auto; align-items: center; gap: 9px; width: 100%; padding: 12px 3px; border: 0; border-bottom: 1px solid rgba(255,255,255,.07); background: transparent; color: var(--text); text-align: left; cursor: pointer; }
.library-row:hover, .library-row.selected { background: rgba(125,211,252,.045); }
.library-row-title { overflow: hidden; font-size: 11px; text-overflow: ellipsis; white-space: nowrap; }
.library-row small { color: var(--dim); font: 9px var(--mono); }
.library-arrow { color: var(--accent); font: 16px var(--mono); }
.library-empty { padding: 22px 4px; color: var(--dim); font-size: 10px; line-height: 1.6; }
.library-detail { display: none; margin-top: 10px; }
.library-detail.open { display: block; animation: libraryIn .32s ease both; }
@keyframes libraryIn { from { opacity: 0; transform: translateX(14px); } to { opacity: 1; transform: translateX(0); } }
.library-back { padding: 5px 0 12px; border: 0; background: none; color: var(--accent); font: 9px var(--mono); cursor: pointer; }
.library-tree { display: flex; align-items: stretch; gap: 7px; overflow-x: auto; padding: 4px 0 12px; }
.library-tree-col { flex: 0 0 112px; min-width: 0; border-left: 1px solid rgba(125,211,252,.22); padding-left: 8px; }
.library-tree-col label { display: block; margin-bottom: 8px; color: var(--dim); font: 8px var(--mono); text-transform: uppercase; }
.library-tree-node { display: block; width: 100%; margin: 0 0 5px; padding: 7px 6px; border: 1px solid rgba(255,255,255,.08); border-radius: 4px; background: rgba(255,255,255,.025); color: var(--muted); font-size: 9px; text-align: left; }
.library-tree-node.current { border-color: rgba(125,211,252,.35); color: var(--accent); }
.library-tree-note { color: var(--dim); font-size: 9px; line-height: 1.55; }
.memory-stats { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; padding-top: 15px; }
.memory-stats span { display: block; color: var(--dim); font-size: 9px; letter-spacing: .1em; text-transform: uppercase; }
.memory-stats b { display: block; margin-top: 6px; color: var(--text); font-family: var(--mono); font-size: 11px; font-weight: 400; }

.stream-panel { margin-top: 36px; padding-top: 12px; border-top: 1px solid rgba(255,255,255,.14); }
.event-terminal { height: 184px; margin-top: 14px; overflow: hidden; font-family: var(--mono); }
.act-row { display: grid; grid-template-columns: 74px 180px 1fr; gap: 12px; padding: 6px 0; border: 0; color: var(--muted); font-family: var(--mono); font-size: 11px; }
.act-row time { color: var(--dim); }
.event-type { color: var(--accent); }
.event-copy { overflow: hidden; color: var(--text); text-overflow: ellipsis; white-space: nowrap; }
.act-loading { padding: 8px 0; color: var(--dim); font-size: 11px; }

.sbar { top: auto; bottom: 0; padding: 14px 32px; border-top: 1px solid rgba(255,255,255,.08); border-bottom: 0; background: rgba(8,13,24,.78); }
.sbar::before { content: 'CARAPACE'; margin-right: 26px; color: var(--text); font-family: var(--mono); font-size: 12px; letter-spacing: .18em; }
.sbar-l { gap: 18px; }
.sbar-i { font-family: var(--mono); font-size: 10px; }

@media (max-width: 960px) {
  .runtime-dashboard { width: min(100% - 40px, 680px); }
  .runtime-grid { grid-template-columns: 1fr; gap: 28px; }
  .focus-panel { order: -1; min-height: 0; }
  .memory-map { height: 220px; }
}
@media (max-width: 620px) {
  .snap-viewport { padding-bottom: 48px; }
  .runtime-dashboard { width: calc(100% - 28px); }
  .page:nth-child(3) .runtime-dashboard { padding-top: 52px; }
  .focus-panel { padding: 18px; }
  .focus-facts { grid-template-columns: 1fr; }
  .focus-facts > div, .focus-facts > div + div { padding: 11px 0; border-left: 0; border-bottom: 1px solid rgba(255,255,255,.08); }
  .timeline-row { grid-template-columns: 58px 1fr; }
  .timeline-row small { display: none; }
  .act-row { grid-template-columns: 60px 1fr; }
  .conversation-page { padding: 52px 14px 72px; }
  .conversation-shell { height: calc(100vh - 150px); padding: 20px 16px 18px; }
  .event-copy { display: none; }
  .sbar { padding: 14px; }
  .sbar::before { margin-right: 14px; }
  .sbar-i:nth-child(2), .sbar-i:nth-child(3), .sbar-r { display: none; }
}
</style>
<link rel="stylesheet" href="/dashboard/assets/themes/carapace-prime/theme.css">
<link rel="stylesheet" href="/dashboard/assets/themes/underwater/theme.css">
<link rel="stylesheet" href="/dashboard/assets/themes/y2k/theme.css">
</head>
<body>

<!-- Ambient light beams -->
<div class="ambient"></div>

<canvas class="underwater-canvas" id="underwaterCanvas" aria-hidden="true"></canvas>
<svg class="mono-orbit-fallback" viewBox="0 0 56 56" aria-hidden="true"><g class="fallback-arcs"><path d="M 49 28 A 21 21 0 0 1 34 48"/><path d="M 22 49 A 21 21 0 0 1 7 28"/><path d="M 9 17 A 21 21 0 0 1 38 10"/></g></svg>

<!-- Scan line texture -->
<div class="scanlines"></div>

<div class="snap-viewport">
  <!-- PAGE 1: CARAPACE main interface -->
  <div class="page">
    <div class="wrap">
      <section class="hero">
        <div class="hero-identity">
          <div class="hero-eyebrow">Personal Intelligence System</div>
          <h1 class="hero-title"><span class="hero-word">CARAPACE</span></h1>
          <p class="hero-sub">Autonomous Workspace</p>
          <div class="hero-lower">
            <div class="core-wrap">
              <svg class="core-svg" viewBox="0 0 300 300">
                <circle class="cring cring-1" cx="150" cy="150" r="55" />
                <circle class="cring cring-2" cx="150" cy="150" r="78" />
                <circle class="cring cring-3" cx="150" cy="150" r="104" />
                <circle class="cring cring-4" cx="150" cy="150" r="132" />
              </svg>
              <div class="cdot"></div>
            </div>
            <div class="scroll"><div class="scroll-t">Explore</div><div class="scroll-l"></div></div>
          </div>
          <div class="strip">
            <div class="strip-item"><div class="strip-n" id="hero-agents">${agents.length}</div><div class="strip-l">Agents</div></div>
            <div class="strip-sep"></div>
            <div class="strip-item"><div class="strip-n" id="hero-core">${carapaceOk ? 'Online' : 'Offline'}</div><div class="strip-l">Core</div></div>
            <div class="strip-sep"></div>
            <div class="strip-item"><div class="strip-n" id="hero-lastseen">${state.feishu.lastMessageAt ? relTime(state.feishu.lastMessageAt) : '—'}</div><div class="strip-l">Last seen</div></div>
          </div>
        </div>
        <div class="hero-chat" id="heroChat">
          <div class="cmd">
            <div class="cmd-field" id="cmdFld"><div class="cmd-icon">⬡</div><input type="text" class="cmd-input" placeholder="Ask Carapace anything…" id="cmdIn" autocomplete="off" spellcheck="false"></div>
            <div class="cmd-hints"><span class="cmd-h"><kbd>↵</kbd> Send</span><span class="cmd-h"><kbd>Ctrl K</kbd> Focus</span><span class="cmd-h"><kbd>Esc</kbd> Clear</span></div>
          </div>
        </div>
      </section>
    </div>
  </div>

  <!-- PAGE 2: Conversation workspace -->
  <div class="page conversation-page" id="conversationPage">
    <div class="conversation-wrapper">
      ${localAuth ? '' : `<div class="dashboard-auth-bar">
        <input id="dashboardAuthToken" type="password" autocomplete="off" aria-label="Dashboard authentication token" placeholder="Authorization token">
        <button id="dashboardAuthButton" type="button">Unlock</button>
        <span id="dashboardAuthStatus" role="status"></span>
      </div>`}
      <section class="conversation-shell" aria-label="Conversation">
        <div class="conversation-label"><strong>CARAPACE / CONVERSATION</strong><div class="conversation-actions"><span id="conversation-state">READY</span></div></div>
        <div class="chat-thread" id="chatThread" aria-live="polite"></div>
        <button class="chat-close" id="chatClose" type="button" title="Close conversation" aria-label="Close conversation">×</button>
        <div class="cmd">
          <div class="cmd-field"><div class="cmd-icon">⬡</div><input type="text" class="cmd-input" placeholder="Ask Carapace anything…" id="conversationCmdIn" autocomplete="off" spellcheck="false"></div>
        </div>
      </section>
    </div>
  </div>

  <!-- PAGE 3: Runtime Dashboard V2 -->
  <div class="page">
    <main class="runtime-dashboard">
      <section class="runtime-grid">
        <aside class="source-panel">
          <div class="panel-head"><span>Information Sources</span><b id="agent-count">${agents.length}</b></div>
          <div class="agent-list">
            ${agents.length === 0 ? '<div class="agent-item"><span class="agent-name">No source online</span></div>' : agents.map((a, i) => `
              <div class="agent-item">
                <div class="agent-top"><span class="agent-dot ${i === 0 ? 'on' : 'idle'}"></span><span class="agent-name">${a.name}</span></div>
                <div class="agent-facts"><span>${i === 0 ? 'active now' : 'standing by'}</span><span>calls today —</span></div>
              </div>`).join('')}
          </div>
        </aside>

        <section class="focus-panel" aria-label="Current Focus">
          <div class="focus-head"><span>Current Focus</span><span class="focus-state" id="focus-state">Idle</span></div>
          <div class="focus-body">
            <div class="focus-status"><span class="focus-pulse"></span><span id="focus-status">Idle</span></div>
            <p id="focus-description">Waiting for a signal that needs attention.</p>
            <div class="focus-facts">
              <div><span>Trigger Source</span><strong id="focus-trigger">—</strong></div>
              <div><span>Attention Rule</span><strong id="focus-rule">—</strong></div>
              <div><span>Active Tasks</span><strong id="focus-tasks">0</strong></div>
            </div>
            <div class="focus-budget"><div class="budget-ring" id="budget-ring"><span id="focus-budget">—</span></div><div><span>Cognitive Budget</span><strong>Not configured</strong></div></div>
          </div>
          <div class="timeline-head">Recent Cognition</div>
          <div class="focus-timeline" id="focus-timeline"><div class="timeline-empty">No cognition events recorded.</div></div>
        </section>

        <aside class="memory-panel">
          <div class="panel-head"><span>LIBRARIES</span><b id="memory-total">0</b></div>
          <div class="library-tabs" role="tablist" aria-label="库类型">
            <button class="library-tab active" type="button" data-library-tab="memory" role="tab" aria-selected="true">记忆库</button>
            <button class="library-tab" type="button" data-library-tab="skills" role="tab" aria-selected="false">技能库</button>
          </div>
          <div class="library-list" id="library-list" aria-live="polite"></div>
          <div class="library-detail" id="library-detail"></div>
          <div class="memory-stats" id="library-stats"><div><span>记忆条目</span><b id="memory-retrieved">—</b></div><div><span>最近更新</span><b id="memory-reflection">—</b></div></div>
        </aside>
      </section>
      <section class="stream-panel">
        <div class="panel-head"><span>Event Stream</span><b id="runtime-buffer">—</b></div>
        <div class="event-terminal" id="actFeed"><div class="act-loading">Awaiting runtime events…</div></div>
      </section>
    </main>
  </div>

</div>

<!-- Theme picker -->
<div class="tpicker">
  <button class="tbtn" id="tBtn" title="Switch theme" aria-label="Switch theme">◈</button>
  <div class="tmenu" id="tMenu">
    <div class="titem active" data-theme="carapace-prime"><div class="tdot"></div>Carapace Prime / Mono</div>
    <div class="titem" data-theme="underwater"><div class="tdot" style="background:#7dd3fc;box-shadow:0 0 6px #7dd3fc"></div>Carapace Underwater</div>
    <div class="titem" data-theme="y2k"><div class="tdot" style="background:#214c87"></div>Y2K / Crystal Array</div>
  </div>
</div>

<!-- Status bar — fixed bottom, above snap viewport -->
<div class="sbar">
  <div class="sbar-l">
    <div class="sbar-i">
      <div class="sbar-pip" id="sb-pip-carapace"></div>
      <span id="sb-txt-carapace">Carapace ${carapaceOk ? 'active' : 'inactive'}</span>
    </div>
    <div class="sbar-i">
      <div class="sbar-pip" id="sb-pip-receiver"></div>
      <span id="sb-txt-receiver">Receiver ${receiverOk ? 'ready' : 'down'}</span>
    </div>
    <div class="sbar-i">
      <div class="sbar-pip" id="sb-pip-feishu"></div>
      <span id="sb-txt-feishu">Feishu ${state.feishu.lastMessageAt ? 'connected' : 'idle'}</span>
    </div>
  </div>
  <div class="sbar-r" id="sbar-time">${new Date().toLocaleString('zh-CN', { hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}</div>
</div>

<script type="module" src="/dashboard/assets/themes/y2k/index.js"></script>

<script src="/dashboard/assets/themes/carapace-prime/shader.js"></script>
<script src="/dashboard/assets/themes/underwater/shader.js"></script>
<script src="/dashboard/assets/themes/shared/renderer.js"></script>
<script src="/dashboard/assets/themes/carapace-prime/effects.js"></script>
<script>
document.addEventListener('DOMContentLoaded', function() {
  /* ─── Helpers ─── */
  var $ = function(id) { return document.getElementById(id) }
  var themeRenderer = window.createDashboardThemeRenderer(${dashboardSecret.length < 32})
  var primeEffects = window.createCarapacePrimeEffects()

  function relTime(ts) {
    if (!ts) return '—'
    var diff = Date.now() - ts
    if (diff < 60000) return Math.floor(diff / 1000) + 's ago'
    if (diff < 3600000) return Math.floor(diff / 60000) + 'm ago'
    return Math.floor(diff / 3600000) + 'h ago'
  }

  function esc(s) {
    var d = document.createElement('div')
    d.textContent = s
    return d.innerHTML
  }

  /* ─── Theme picker ─── */
  var tBtn = $('tBtn')
  var tMenu = $('tMenu')
  var savedTheme = localStorage.getItem('carapace-theme')
  if (savedTheme === 'carapace-prime' || savedTheme === 'underwater' || savedTheme === 'y2k') applyTheme(savedTheme, false)
  tBtn && tBtn.addEventListener('click', function(e) {
    e.stopPropagation()
    tMenu && tMenu.classList.toggle('open')
  })
  document.addEventListener('click', function() { tMenu && tMenu.classList.remove('open') })
  tMenu && tMenu.querySelectorAll('.titem').forEach(function(item) {
    item.addEventListener('click', function(e) {
      e.stopPropagation()
      applyTheme(item.dataset.theme || 'carapace-prime', true)
      tMenu && tMenu.classList.remove('open')
    })
  })
  function applyTheme(theme, save) {
    if (theme !== 'carapace-prime' && theme !== 'underwater' && theme !== 'y2k') return
    document.body.setAttribute('data-theme', theme)
    if (save) localStorage.setItem('carapace-theme', theme)
    tMenu && tMenu.querySelectorAll('.titem').forEach(function(it) { it.classList.toggle('active', it.dataset.theme === theme) })
    themeRenderer.setUnderwaterTheme(theme === 'underwater')
    if (snapViewport) alignY2KPage()
  }

  /* ─── Status bar & hero live update ─── */
  async function refreshStatus() {
    var started = performance.now()
    try {
      var r = await fetch('/api/runtime/state')
      if (!r.ok) throw new Error('state unavailable')
      var d = await r.json()
      var runtime = d.state || {}
      var agents = runtime.agents || []

      var heroAgents = $('hero-agents')
      var heroCore = $('hero-core')
      var heroLastseen = $('hero-lastseen')
      if (heroAgents) heroAgents.textContent = String(agents.length)
      if (heroCore) heroCore.textContent = 'Online'
      if (heroLastseen) heroLastseen.textContent = runtime.mode || 'idle'

      var carapacePip = $('sb-pip-carapace')
      var carapaceTxt = $('sb-txt-carapace')
      var recvPip = $('sb-pip-receiver')
      var recvTxt = $('sb-txt-receiver')
      var feishuPip = $('sb-pip-feishu')
      var feishuTxt = $('sb-txt-feishu')

      if (carapacePip) carapacePip.className = 'sbar-pip l'
      if (carapaceTxt) carapaceTxt.textContent = 'Runtime active'
      if (recvPip) recvPip.className = 'sbar-pip l'
      if (recvTxt) recvTxt.textContent = 'Event stream ready'
      if (feishuPip) feishuPip.className = 'sbar-pip ' + (runtime.cognition && runtime.cognition.active ? 'l' : 'n')
      if (feishuTxt) feishuTxt.textContent = runtime.cognition && runtime.cognition.active ? 'Cognition active' : 'Cognition idle'

      var agentCount = $('agent-count')
      if (agentCount) agentCount.textContent = String(agents.length)

      renderAgentList(agents)
      renderFocus(runtime)
      document.dispatchEvent(new CustomEvent('carapace:state-latency', { detail: Math.round(performance.now() - started) }))
    } catch (_) { document.dispatchEvent(new CustomEvent('carapace:state-latency', { detail: null })) }
  }

  function renderAgentList(agents) {
    var list = document.querySelector('.agent-list')
    if (!list) return
    if (!agents.length) {
      list.innerHTML = '<div class="agent-item"><span class="agent-name">No source online</span></div>'
      return
    }
    list.innerHTML = agents.map(function(a, i) {
      var on = i === 0
      return '<div class="agent-item">' +
        '<div class="agent-top"><span class="agent-dot ' + (a.status === 'online' ? 'on' : 'idle') + '"></span><span class="agent-name">' + esc(a.id) + '</span></div>' +
        '<div class="agent-facts"><span>' + (a.status === 'online' ? 'online' : 'offline') + '</span><span>' + esc((a.capabilities || []).join(', ') || 'ready') + '</span></div>' +
      '</div>'
    }).join('')
  }

  function renderFocus(runtime) {
    var status = runtime.mode || 'idle'
    document.dispatchEvent(new CustomEvent('carapace:runtime-state', { detail: runtime }))
    var statusEl = $('focus-status')
    var badge = $('focus-state')
    var description = $('focus-description')
    var trigger = $('focus-trigger')
    var rule = $('focus-rule')
    var tasks = $('focus-tasks')
    if (statusEl) statusEl.textContent = status
    if (badge) { badge.textContent = status; badge.className = 'focus-state ' + String(status).toLowerCase() }
    if (description) description.textContent = runtime.focus && runtime.focus.label || 'Waiting for a signal that needs attention.'
    if (trigger) trigger.textContent = runtime.focus && runtime.focus.source || '—'
    if (rule) rule.textContent = runtime.focus && runtime.focus.reason || '—'
    if (tasks) tasks.textContent = String(runtime.tasks && runtime.tasks.pendingAttention || 0)
    var timeline = $('focus-timeline')
    if (timeline) {
      var events = Array.isArray(runtime.recentEvents) ? runtime.recentEvents : []
      timeline.innerHTML = events.length ? events.map(function(event) {
        var time = new Date(event.at).toLocaleTimeString('zh-CN', { hour12: false })
        return '<div class="timeline-row"><time>' + esc(time) + '</time><span>' + esc(event.summary) + '</span><small>' + esc(event.source || 'runtime') + '</small></div>'
      }).join('') : '<div class="timeline-empty">No cognition events recorded.</div>'
    }
  }

  /* ─── Activity feed ─── */
  async function refreshActivity() {
    try {
      var r = await fetch('/api/runtime/events?limit=20')
      if (!r.ok) return
      var d = await r.json()
      var feed = $('actFeed')
      if (!feed) return
      var buffer = $('runtime-buffer')
      if (buffer) buffer.textContent = (d.events || []).length + ' recent'

      if (!d.events || !d.events.length) {
        feed.innerHTML = '<div class="act-loading" style="font-size:12px;color:var(--dim);padding:8px 0">No events yet</div>'
        return
      }

      feed.innerHTML = d.events.slice(0, 15).map(function(ev) {
        var icon = ev.type === 'message.received' ? '✉' : '◉'
        var cls = ev.type === 'message.received' ? 'act-av-ac' : 'act-av-g'
        var label = ev.summary || 'Runtime event'
        var text = ev.message && ev.message.text
          ? (String(ev.message.text).slice(0, 60) + (String(ev.message.text).length > 60 ? '…' : ''))
          : (ev.source || label)
        var meta = new Date(ev.at).toLocaleTimeString('zh-CN', { hour12: false })
        return '<div class="act-row"><time>' + esc(meta) + '</time><span class="event-type">' + esc(label) + '</span><span class="event-copy">' + esc(text) + '</span></div>'
      }).join('')
    } catch (_) {}
  }

  async function refreshRuntimeTelemetry() {
    var rules = $('runtime-rules')
    if (rules) rules.textContent = 'Runtime presentation v1'
  }

  /* ─── Memory Ocean counts ─── */
  async function refreshMemory() {
    try {
      var r = await fetch('/api/runtime/state')
      if (!r.ok) return
      var d = await r.json()
      var memory = d.state && d.state.memory
      if (!memory || !memory.layers) return
      currentMemorySnapshot = memory
      var memoryTotal = $('memory-total')
      if (memoryTotal) memoryTotal.textContent = String(memory.total || 0)
      renderLibrary(memory)
    } catch (_) {}
  }

  var libraryMode = 'memory'
  var selectedLibrary = null
  var currentMemorySnapshot = { total: 0, layers: [] }
  var memoryLabels = { projects: '项目记忆', knowledge: '知识记忆', preferences: '偏好记忆', experiences: '经历记忆' }
  function libraryEscape(value) {
    return String(value).replace(/[&<>"']/g, function(char) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]
    })
  }
  function renderLibrary(memory) {
    var list = $('library-list')
    var detail = $('library-detail')
    var stats = $('library-stats')
    if (!list || !detail) return
    if (libraryMode === 'skills') {
      if (stats) stats.style.display = 'none'
      if (!selectedLibrary) {
        list.innerHTML = '<button class="library-row" type="button" data-library-id="registered-skills"><span class="library-row-title">技能目录</span><small>未接入</small><span class="library-arrow">›</span></button><div class="library-empty">当前尚无独立技能目录；已注册的 Action Handler 不等同于技能目录项。</div>'
        detail.classList.remove('open')
        detail.innerHTML = ''
        list.querySelector('[data-library-id]').onclick = function() { selectedLibrary = 'registered-skills'; renderLibrary(memory) }
        return
      }
      list.innerHTML = ''
      detail.innerHTML = '<button class="library-back" type="button">← 返回技能库</button><div class="library-tree"><div class="library-tree-col"><label>目录</label><div class="library-tree-node current">技能库</div></div><div class="library-tree-col"><label>状态</label><div class="library-tree-node">尚未接入</div></div><div class="library-tree-col"><label>说明</label><p class="library-tree-note">当前 Runtime 尚无稳定技能目录元数据；接入规格文档不会被显示为可执行能力。</p></div></div>'
      detail.classList.add('open')
      detail.querySelector('.library-back').onclick = function() { selectedLibrary = null; renderLibrary(memory) }
      return
    }
    if (stats) stats.style.display = ''
    var layers = memory && Array.isArray(memory.layers) ? memory.layers : []
    list.innerHTML = layers.map(function(layer) {
      return '<button class="library-row' + (selectedLibrary === layer.id ? ' selected' : '') + '" type="button" data-library-id="' + libraryEscape(layer.id) + '"><span class="library-row-title">' + libraryEscape(memoryLabels[layer.id] || layer.id) + '</span><small>' + (Number(layer.count) || 0) + ' 条</small><span class="library-arrow">›</span></button>'
    }).join('') || '<div class="library-empty">记忆库尚无可展示数据。</div>'
    var total = $('memory-retrieved')
    var updated = $('memory-reflection')
    if (total) total.textContent = String(memory && memory.total || 0)
    if (updated) {
      var latest = layers.reduce(function(max, layer) { return Math.max(max, Number(layer.updatedAt) || 0) }, 0)
      updated.textContent = latest ? new Date(latest).toLocaleDateString() : '—'
    }
    list.querySelectorAll('[data-library-id]').forEach(function(row) {
      row.onclick = function() { selectedLibrary = row.getAttribute('data-library-id'); renderLibrary(memory) }
    })
    if (!selectedLibrary) { detail.classList.remove('open'); detail.innerHTML = ''; return }
    var chosen = layers.find(function(layer) { return layer.id === selectedLibrary })
    if (!chosen) { selectedLibrary = null; detail.classList.remove('open'); return }
    var nsByLayer = { projects: ['food-agent'], knowledge: ['knowledge'], preferences: ['preferences'], experiences: ['experiences', 'memory'] }
    var namespaces = nsByLayer[chosen.id] || []
    detail.innerHTML = '<button class="library-back" type="button">← 返回记忆库</button><div class="library-tree"><div class="library-tree-col"><label>记忆层</label><div class="library-tree-node current">' + libraryEscape(memoryLabels[chosen.id] || chosen.id) + '</div></div><div class="library-tree-col"><label>档案夹</label>' + namespaces.map(function(ns) { return '<div class="library-tree-node">' + libraryEscape(ns) + '</div>' }).join('') + '</div><div class="library-tree-col"><label>记录</label><div class="library-tree-node">' + (Number(chosen.count) || 0) + ' 条可检索记忆</div><p class="library-tree-note">此视图展示当前汇总；记忆分类字段尚未实施，未推断更细的功能类别。</p></div></div>'
    detail.classList.add('open')
    detail.querySelector('.library-back').onclick = function() { selectedLibrary = null; renderLibrary(memory) }
  }

  document.querySelectorAll('[data-library-tab]').forEach(function(tab) {
    tab.addEventListener('click', function() {
      libraryMode = tab.getAttribute('data-library-tab')
      selectedLibrary = null
      document.querySelectorAll('[data-library-tab]').forEach(function(item) {
        var active = item === tab
        item.classList.toggle('active', active)
        item.setAttribute('aria-selected', String(active))
      })
      renderLibrary(currentMemorySnapshot)
    })
  })

  /* ─── Command bar ─── */
  var inp = $('cmdIn')
  var conversationInp = $('conversationCmdIn')
  var fld = $('cmdFld')
  var chatThread = $('chatThread')
  var chatClose = $('chatClose')
  fld && fld.addEventListener('click', function(e) { if (!e.target.closest('button')) inp?.focus() })
  chatClose && chatClose.addEventListener('click', function() {
    closeConversation()
  })
  conversationInp && conversationInp.addEventListener('keydown', function(e) {
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229 || !conversationInp.value.trim() || !inp) return
    inp.value = conversationInp.value
    conversationInp.value = ''
    inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
  document.addEventListener('keydown', function(e) {
    if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
      e.preventDefault()
      if (document.body.dataset.theme === 'y2k' && document.body.dataset.dashboardPage !== 'overview') enterChatMode(true)
      else inp?.focus()
    }
    if (e.key === 'Escape' && document.activeElement === inp) { inp.value = ''; inp.blur() }
  })

  var dashboardCsrf = ''
  var localDashboardAuth = ${JSON.stringify(localAuth)}
  var localDashboardLogin
  function ensureLocalDashboardSession() {
    if (!localDashboardAuth || dashboardCsrf) return Promise.resolve()
    if (!localDashboardLogin) {
      localDashboardLogin = fetch('/api/dashboard/auth', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      }).then(function(response) {
        if (!response.ok) throw new Error('local authentication failed')
        return response.json()
      }).then(function(result) {
        dashboardCsrf = result.csrf
      }).finally(function() { localDashboardLogin = undefined })
    }
    return localDashboardLogin
  }
  var authButton = document.getElementById('dashboardAuthButton')
  var authInput = document.getElementById('dashboardAuthToken')
  var authStatus = document.getElementById('dashboardAuthStatus')
  if (authButton && authInput && authStatus) authButton.addEventListener('click', async function() {
    var token = authInput.value
    authInput.value = ''
    try {
      var response = await fetch('/api/dashboard/auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: token }) })
      if (!response.ok) throw new Error('authentication failed')
      var result = await response.json()
      dashboardCsrf = result.csrf
      authStatus.textContent = 'Unlocked'
    } catch (_) { dashboardCsrf = ''; authStatus.textContent = 'Authentication failed' }
  })
  var confirmationPolling = false
  window.setInterval(async function() {
    if (!dashboardCsrf || confirmationPolling) return
    confirmationPolling = true
    try {
      var response = await fetch('/api/dashboard/confirmation', { method: 'POST', headers: { 'content-type': 'application/json', 'x-carapace-csrf': dashboardCsrf }, body: '{}' })
      if (!response.ok) { dashboardCsrf = ''; if (authStatus) authStatus.textContent = 'Session expired'; return }
      var result = await response.json()
      if (result.prompt && window.confirm(result.prompt)) {
        var approval = result.prompt.match(/确认 [a-f0-9]{24}$/)
        if (approval) await fetch('/api/dashboard/confirmation', { method: 'POST', headers: { 'content-type': 'application/json', 'x-carapace-csrf': dashboardCsrf }, body: JSON.stringify({ approval: approval[0] }) })
      }
    } catch (_) {} finally { confirmationPolling = false }
  }, 1500)
  var deliveredReminderIds = {}
  var reminderPolling = false
  window.setInterval(async function() {
    if (!dashboardCsrf || reminderPolling) return
    reminderPolling = true
    try {
      var response = await fetch('/api/dashboard/reminders', { method: 'GET', headers: { 'x-carapace-csrf': dashboardCsrf } })
      if (!response.ok) { if (response.status === 403) { dashboardCsrf = ''; if (authStatus) authStatus.textContent = 'Session expired' } return }
      var result = await response.json()
      ;(result.reminders || []).forEach(function(reminder) {
        if (!reminder || !reminder.id || deliveredReminderIds[reminder.id]) return
        deliveredReminderIds[reminder.id] = true
        appendChatMessage('reminder-' + reminder.id, 'carapace reminder', 'Reminder: ' + reminder.text)
        appendActivity('◷', 'act-av-g', esc(reminder.text), 'scheduled reminder', reminder.id)
      })
    } catch (_) {} finally { reminderPolling = false }
  }, 2000)
  inp && inp.addEventListener('keydown', async function(e) {
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229 || !inp.value.trim()) return
    var text = inp.value.trim()
    inp.value = ''

    var id = 'msg-' + Date.now()
    var dashboardSessionId = ''
    var dashboardDevice = 'unknown'
    try {
      dashboardSessionId = sessionStorage.getItem('carapace-session-id') || ''
      if (!dashboardSessionId) {
        dashboardSessionId = 'client-' + Math.random().toString(36).slice(2)
        sessionStorage.setItem('carapace-session-id', dashboardSessionId)
      }
    } catch (_) {}
    try {
      var ua = navigator.userAgent || ''
      var touch = navigator.maxTouchPoints || 0
      if (/iPad|Android(?!.*Mobile)|Tablet/i.test(ua)) dashboardDevice = 'tablet'
      else if (/Android|iPhone|iPod|Mobile/i.test(ua) || (touch > 1 && window.innerWidth < 800)) dashboardDevice = 'mobile'
      else dashboardDevice = 'desktop'
    } catch (_) {}
    enterChatMode(true)
    appendChatMessage(id + '-user', 'user', text)
    appendChatMessage(id, 'carapace pending', 'Carapace is thinking…')
    appendActivity('◉', 'act-av-g', esc(text), 'sending…', id)

    try {
      await ensureLocalDashboardSession()
      var r = await fetch('/api/runtime/commands', {
        method: 'POST',
        headers: dashboardCsrf ? { 'content-type': 'application/json', 'x-carapace-csrf': dashboardCsrf } : { 'content-type': 'application/json' },
        body: JSON.stringify({ text: text, id: id, sessionId: dashboardSessionId || undefined, device: dashboardDevice }),
      })
      if (!r.ok) throw new Error('chat failed')
    } catch (_) {
      updateActivity(id, '◌', 'act-av-a', esc(text), 'send failed')
      updateChatMessage(id, 'carapace', 'Message could not be sent. Please try again.')
    }
  })

  function enterChatMode(focusInput) {
    document.body.classList.add('chat-mode')
    var conversationPage = $('conversationPage')
    if (conversationPage) conversationPage.classList.add('active')
    refreshVisiblePages()
    resetConversationIdle()
    if (document.body.dataset.theme === 'y2k') {
      goToY2KPage(1, focusInput && function() { conversationInp?.focus({ preventScroll: true }) })
      return
    }
    document.body.dataset.dashboardPage = 'conversation'
    if (snapViewport && pages[1]) {
      currentPage = 1
      isScrolling = true
      wheelCooldown = true
      smoothScrollTo(snapViewport, pages[1].offsetTop, 1100, function() {
        isScrolling = false
        window.setTimeout(function() { wheelCooldown = false }, 360)
      })
    }
  }

  var conversationIdleTimer = null
  var conversationClosing = false
  function resetConversationIdle() {
    if (conversationIdleTimer) window.clearTimeout(conversationIdleTimer)
    conversationIdleTimer = window.setTimeout(function() {
      if (document.body.classList.contains('chat-mode')) closeConversation()
    }, 5 * 60 * 1000)
  }
  function closeConversation() {
    if (conversationClosing) return
    if (conversationIdleTimer) window.clearTimeout(conversationIdleTimer)
    var conversationPage = $('conversationPage')
    if (document.body.dataset.theme === 'y2k') {
      var wasRuntime = document.body.dataset.dashboardPage === 'runtime'
      var wasConversation = document.body.dataset.dashboardPage === 'conversation'
      document.body.classList.remove('chat-mode')
      conversationPage?.classList.remove('active')
      refreshVisiblePages()
      currentPage = wasRuntime ? pages.length - 1 : 0
      alignY2KPage()
      if (wasConversation) document.querySelector('.y2k-nav [data-y2k-view="overview"]')?.focus({ preventScroll: true })
      return
    }
    var finishClose = function() {
      document.body.classList.remove('chat-mode')
      if (conversationPage) conversationPage.classList.remove('active')
      refreshVisiblePages()
      currentPage = 0
      document.body.dataset.dashboardPage = 'overview'
      conversationClosing = false
      isScrolling = false
      window.setTimeout(function() { wheelCooldown = false }, 360)
    }
    if (snapViewport && snapViewport.scrollTop > 1) {
      conversationClosing = true
      isScrolling = true
      wheelCooldown = true
      smoothScrollTo(snapViewport, 0, 1100, finishClose)
    } else {
      finishClose()
    }
  }

  function appendChatMessage(id, classes, text) {
    if (!chatThread) return
    var message = document.createElement('div')
    message.id = 'chat-' + id
    message.className = 'chat-msg ' + classes
    message.textContent = text
    chatThread.appendChild(message)
    chatThread.scrollTop = chatThread.scrollHeight
    resetConversationIdle()
  }

  function updateChatMessage(id, classes, text) {
    var message = $('chat-' + id)
    if (!message) return
    message.className = 'chat-msg ' + classes
    message.textContent = text || 'No response received.'
  }

  function appendActivity(icon, cls, text, meta, id) {
    var feed = $('actFeed')
    if (!feed) return
    var loading = feed.querySelector('.act-loading')
    if (loading) loading.remove()
    var row = document.createElement('div')
    row.className = 'act-row'
    row.id = 'act-' + id
    row.innerHTML = '<div class="act-av ' + cls + '">' + icon + '</div>' +
      '<div class="act-b">' +
        '<div class="act-t">' + text + '</div>' +
        '<div class="act-m">' + meta + '</div>' +
      '</div>'
    feed.insertBefore(row, feed.firstChild)
    while (feed.children.length > 20) feed.removeChild(feed.lastChild)
  }

  function updateActivity(id, icon, cls, text, meta) {
    var row = $('act-' + id)
    if (!row) return
    row.innerHTML = '<div class="act-av ' + cls + '">' + icon + '</div>' +
      '<div class="act-b">' +
        '<div class="act-t">' + text + '</div>' +
        '<div class="act-m">' + meta + '</div>' +
      '</div>'
  }

  /* ─── SSE — real-time Carapace replies ─── */
  var evtSrc = null
  function connectSSE() {
    if (evtSrc) evtSrc.close()
    evtSrc = new EventSource('/api/runtime/stream')
    evtSrc.addEventListener('runtime-state', function(e) {
      try {
        var runtime = JSON.parse(e.data)
        renderFocus(runtime)
        themeRenderer.setCognitionCoreReady(runtime.cognitionCoreReady === true)
        if (runtime.cognition && runtime.cognition.active) themeRenderer.setUnderwaterThinking(true)
      } catch (_) {}
    })
    evtSrc.addEventListener('runtime-event', function(e) {
      try {
        var ev = JSON.parse(e.data)
        if (ev.type === 'cognition.started') {
          themeRenderer.setCognitionCoreReady(true)
          themeRenderer.setUnderwaterThinking(true)
        } else if (ev.type === 'message.completed') {
          var replyFinished = ev.next !== 'continue' && ev.next !== 'wait'
          if (!document.body.classList.contains('chat-mode')) enterChatMode()
          var reply = ev.message && ev.message.text || 'No response received.'
          if (ev.correlationId) updateActivity(ev.correlationId, '◉', 'act-av-g', esc(reply), new Date(ev.at).toLocaleTimeString('zh-CN', { hour12: false }))
          var pendingBubble = ev.correlationId && $('chat-' + ev.correlationId)
          if (pendingBubble && pendingBubble.classList.contains('pending') && pendingBubble.parentNode) pendingBubble.parentNode.removeChild(pendingBubble)
          if (reply) appendChatMessage(ev.messageId || ev.correlationId, 'carapace', reply)
          if (replyFinished) {
            themeRenderer.setUnderwaterThinking(false)
            themeRenderer.triggerUnderwaterPulse()
            primeEffects.triggerMonochromeComponentWave()
          }
        } else if (ev.type === 'message.silent' || ev.type === 'cognition.completed' || ev.type === 'cognition.failed') {
          themeRenderer.setUnderwaterThinking(false)
          // Cognition may intentionally produce no reply (for example no_action).
          // End only the pending bubble associated with this dashboard request.
          var pendingId = ev.correlationId && 'chat-' + ev.correlationId
          var pending = pendingId ? $(pendingId) : null
          if (pending && pending.classList.contains('pending') && pending.parentNode) pending.parentNode.removeChild(pending)
        }
      } catch (_) {}
    })
    evtSrc.onerror = function() {
      evtSrc && evtSrc.close()
      setTimeout(connectSSE, 5000)
    }
  }

  /* ─── Clock ─── */
  function tick() {
    var el = $('sbar-time')
    if (el) el.textContent = new Date().toLocaleString('zh-CN', { hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
  }

  /* ─── Wheel scroll — one wheel tick = one full page snap ─── */
  var snapViewport = document.querySelector('.snap-viewport')
  var pages = []
  function refreshVisiblePages() {
    pages = snapViewport
      ? Array.prototype.filter.call(snapViewport.querySelectorAll('.page'), function(page) {
        return window.getComputedStyle(page).display !== 'none'
      })
      : []
  }
  refreshVisiblePages()
  var currentPage = 0
  var isScrolling = false
  var wheelCooldown = false
  var scrollAnimationToken = 0

  function syncY2KPage() {
    var isY2K = document.body.dataset.theme === 'y2k'
    var page = pages[currentPage]
    if (!page || !snapViewport) return
    var name = page.id === 'conversationPage' ? 'conversation' : page.querySelector('.hero') ? 'overview' : 'runtime'
    document.body.dataset.dashboardPage = name
    snapViewport.querySelectorAll('.page').forEach(function(item) { item.inert = isY2K && item !== page })
    document.querySelectorAll('.y2k-nav [data-y2k-view]').forEach(function(button) {
      if (button.dataset.y2kView === name) button.setAttribute('aria-current', 'page')
      else button.removeAttribute('aria-current')
    })
  }

  function alignY2KPage() {
    var page = pages[currentPage]
    if (!page || !snapViewport) return
    ++scrollAnimationToken
    isScrolling = false
    wheelCooldown = false
    snapViewport.scrollTop = page.offsetTop
    syncY2KPage()
  }

  function goToY2KPage(index, after) {
    if (!snapViewport || !pages[index]) return
    currentPage = index
    syncY2KPage()
    var duration = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 440
    smoothScrollTo(snapViewport, pages[index].offsetTop, duration, after)
  }

  document.addEventListener('click', function(e) {
    if (document.body.dataset.theme !== 'y2k' || !snapViewport) return
    var trigger = e.target.closest('[data-y2k-view]')
    if (!trigger) return
    var view = trigger.dataset.y2kView
    if (view === 'conversation') { enterChatMode(true); return }
    var index = view === 'runtime' ? pages.length - 1 : 0
    document.querySelector('.y2k-nav [data-y2k-view="' + view + '"]')?.focus({ preventScroll: true })
    goToY2KPage(index)
  })
  window.addEventListener('resize', function() {
    if (document.body.dataset.theme === 'y2k') alignY2KPage()
  })
  syncY2KPage()

  if (snapViewport) {
    document.addEventListener('wheel', function(e) {
      if (document.body.dataset.theme === 'y2k') return
      // The transcript is the only native scroll zone in chat mode. Everywhere
      // else preserves the full-page animated switch between page one and two.
      var target = e.target
      var inChatTranscript = target && target.closest && target.closest('#chatThread')
      if (document.body.classList.contains('chat-mode') && inChatTranscript) return
      e.preventDefault()
      if (isScrolling || wheelCooldown) return
      var delta = e.deltaY || 0
      if (Math.abs(delta) < 1) return
      var nextPage = currentPage + (delta > 0 ? 1 : -1)
      if (nextPage < 0 || nextPage >= pages.length || nextPage === currentPage) return
      currentPage = nextPage
      isScrolling = true
      wheelCooldown = true
      var targetTop = pages[currentPage].offsetTop
      smoothScrollTo(snapViewport, targetTop, 1450, function() {
        isScrolling = false
        window.setTimeout(function() { wheelCooldown = false }, 360)
      })
    }, { passive: false, capture: true })
  }

  function smoothScrollTo(el, targetTop, duration, onDone) {
    var animationToken = ++scrollAnimationToken
    var startTop = el.scrollTop
    var diff = targetTop - startTop
    if (!duration || Math.abs(diff) < 1) { el.scrollTop = targetTop; onDone && onDone(); return }
    var startTime = null
    function step(timestamp) {
      if (animationToken !== scrollAnimationToken) return
      if (!startTime) startTime = timestamp
      var elapsed = timestamp - startTime
      var progress = Math.min(elapsed / duration, 1)
      // A longer quintic curve avoids the abrupt start/end of the previous snap motion.
      var t = progress < 0.5
        ? 16 * progress * progress * progress * progress * progress
        : 1 - Math.pow(-2 * progress + 2, 5) / 2
      el.scrollTop = startTop + diff * t
      if (progress < 1) {
        requestAnimationFrame(step)
      } else {
        onDone && onDone()
      }
    }
    requestAnimationFrame(step)
  }

  /* ─── Boot ─── */
  refreshStatus()
  refreshActivity()
  refreshRuntimeTelemetry()
  refreshMemory()
  connectSSE()
  tick()

  setInterval(refreshStatus, 5000)
  setInterval(refreshActivity, 5000)
  setInterval(refreshRuntimeTelemetry, 10000)
  setInterval(refreshMemory, 15000)
  setInterval(tick, 10000)
})
</script>
</body>
</html>`
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(html)
  }

  server.listen(DASHBOARD_PORT, '127.0.0.1', () => {
    ctx.logger.info('[dashboard] 仪表盘已启动 http://127.0.0.1:%d/dashboard', DASHBOARD_PORT)
  })

  return () => {
    dashboardSessions.clear()
    unsubscribers.forEach((unsubscribe) => unsubscribe())
    server.close()
  }
}

function sendJson(res: ServerResponse, status: number, obj: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(obj))
}

/** Runtime endpoints are designed for independently served visual frontends. */
function setRuntimeCors(res: ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
}

function sendRuntimeJson(res: ServerResponse, status: number, obj: unknown): void {
  setRuntimeCors(res)
  sendJson(res, status, obj)
}
