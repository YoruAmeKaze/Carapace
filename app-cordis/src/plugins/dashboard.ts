import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createConnection } from 'node:net'
import type { Context } from '@deepseek-ai/cordis'
import type { OrcaConfig } from '../config.js'
import type {
  RuntimePresentationEvent,
  RuntimePresentationMode,
  RuntimePresentationState,
} from '../types/runtime-presentation.js'

/** Dashboard HTTP server port (default 8200，可通过 DASHBOARD_PORT 环境变量覆盖) */
const DASHBOARD_PORT = Number(process.env.DASHBOARD_PORT ?? 8200)

/**
 * Orca 仪表盘插件：
 * - 启动独立 HTTP 服务器（端口 8200），随 Orca 一起运行
 * - 追踪飞书事件到达时间（最近文本/图片）
 * - 追踪 InfoAgents 注册状态
 * - 提供 /dashboard 页面（HTML，带自动刷新）和 /api/status JSON 接口
 * - 检测 Orca 主服务 (8100) 和 Info-Receiver (8101) 端口可达性
 *
 * 访问：http://localhost:8200/dashboard
 */
export function dashboard(ctx: Context, config: OrcaConfig) {
  const state = {
    feishu: { lastMessageAt: null as number | null, lastImageAt: null as number | null },
    orcaPort: config.port,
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
  let cognitionCoreFaulted = false

  function pushFocusEvent(label: string, detail: string): void {
    runtimeFocus.timeline.unshift({ at: Date.now(), label, detail })
    runtimeFocus.timeline.splice(3)
  }

  const unsubscribers = [
    ctx.on('feishu/message', () => { state.feishu.lastMessageAt = Date.now() }),
    ctx.on('feishu/image', () => { state.feishu.lastImageAt = Date.now() }),
    ctx.on('orca/attention', (item: { source?: string; ruleId?: string; reason?: string }) => {
      runtimeFocus.status = 'Waiting'
      runtimeFocus.triggerSource = item.source ?? 'runtime'
      runtimeFocus.attentionRule = item.ruleId ?? '—'
      runtimeFocus.description = item.reason ?? 'An attention signal is waiting to be processed.'
      pushFocusEvent('Attention triggered', `${runtimeFocus.triggerSource} / ${runtimeFocus.attentionRule}`)
    }),
    ctx.on('cognition/started', () => {
      cognitionCoreFaulted = false
      runtimeFocus.status = 'Thinking'
      runtimeFocus.description = 'Orca is evaluating the current attention signal.'
      pushFocusEvent('Cognition started', runtimeFocus.attentionRule)
    }),
    ctx.on('cognition/completed', () => {
      cognitionCoreFaulted = false
      runtimeFocus.status = 'Idle'
      runtimeFocus.description = 'The last cognition completed; Orca is monitoring for the next signal.'
      pushFocusEvent('Cognition completed', runtimeFocus.attentionRule)
    }),
    ctx.on('cognition/failed', () => {
      cognitionCoreFaulted = true
      runtimeFocus.status = 'Idle'
      runtimeFocus.description = 'The last cognition ended without a result.'
      pushFocusEvent('Cognition failed', runtimeFocus.attentionRule)
    }),
    ctx.on('orca/action-result', (result: { action?: string; success?: boolean }) => {
      runtimeFocus.status = 'Acting'
      runtimeFocus.description = result.success === false ? 'The latest action needs attention.' : 'Orca is applying the selected action.'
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
    if (url.pathname.startsWith('/api/runtime/') && req.method === 'OPTIONS') {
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
    const orcaOk = true
    const agents = getInfoAgents()
    const scheduler = ctx.get('cognitiveScheduler') as { getPendingCount(): number; isCognitionRunning(): boolean } | undefined
    sendJson(res, 200, {
      ok: true, ts: Date.now(),
      services: { orca: { port: state.orcaPort, reachable: orcaOk }, infoReceiver: { port: state.receiverPort, reachable: receiverOk } },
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
    if (source === 'orca' && event.type === 'dashboard-reply') {
      const text = typeof event.data?.reply === 'string' ? event.data.reply : ''
      return {
        id, type: 'message.completed', at, source: 'orca', summary: 'Response ready',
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
      ctx.on('orca/attention', (item: { id: string; source?: string }) => {
        write({ id: item.id, type: 'attention.created', at: Date.now(), source: item.source ?? null, summary: 'New attention requires review' }); writeState()
      }),
      ctx.on('cognition/started', (sessionId: string, requestId?: string) => {
        write({ id: sessionId, type: 'cognition.started', at: Date.now(), source: 'orca', summary: 'Cognition started', correlationId: requestId }); writeState()
      }),
      ctx.on('cognition/completed', (sessionId: string, result?: { requestId?: string }) => {
        write({ id: sessionId, type: 'cognition.completed', at: Date.now(), source: 'orca', summary: 'Cognition completed', correlationId: result?.requestId }); writeState()
      }),
      ctx.on('cognition/failed', (sessionId: string, detail?: unknown) => {
        const requestId = detail && typeof detail === 'object' && 'requestId' in detail
          ? String((detail as { requestId: unknown }).requestId)
          : undefined
        write({ id: sessionId, type: 'cognition.failed', at: Date.now(), source: 'orca', summary: 'Cognition did not complete', correlationId: requestId }); writeState()
      }),
      ctx.on('orca/cognition-output', (output: { actionIntent?: { action?: string }; dashboardMessageId?: string }) => {
        if (output.actionIntent?.action !== 'silent' || !output.dashboardMessageId) return
        write({
          id: `silent-${output.dashboardMessageId}-${Date.now()}`,
          type: 'message.silent',
          at: Date.now(),
          source: 'orca',
          summary: 'No response required',
          correlationId: output.dashboardMessageId,
        })
      }),
    ]
    const ping = setInterval(() => res.write(': ping\n\n'), 15_000)
    req.on('close', () => { clearInterval(ping); unsubscribers.forEach((unsubscribe) => unsubscribe()) })
  }

  /**
   * Orca Runtime EventStream 端点（Phase 0+1）：
   * - 返回 EventBus 滑动窗口中最近的 OrcaEvent 列表
   * - query 参数：?limit=N（默认 50，上限 500）&source=feishu（可选过滤）
   * - EventBus 未注入时返回 503
   */
  async function handleEvents(_req: IncomingMessage, res: ServerResponse): Promise<void> {
    const bus = ctx.get('eventBus') as
      | { recent(n: number, filter?: { source?: string }): unknown[]; size(): number }
      | undefined
    if (!bus) {
      sendJson(res, 503, { ok: false, error: 'EventBus 未启用，设置 ORCA_RUNTIME_ENABLED=1 启用 Persistent Context Runtime' })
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
   * Orca Runtime WorldState 端点（Phase 2.A）：
   * - 返回当前 WorldState 快照（WorldStateUpdater 提供 getState()）
   * - WorldState 未注入时返回 503（Orca Runtime 未启用 / WorldState 单独关闭）
   */
  async function handleWorldState(_req: IncomingMessage, res: ServerResponse): Promise<void> {
    const ws = ctx.get('worldState') as
      | { getState(): unknown }
      | undefined
    if (!ws) {
      sendJson(res, 503, { ok: false, error: 'WorldState 未启用，设置 ORCA_RUNTIME_ENABLED=1 启用 Persistent Context Runtime，且 ORCA_WORLD_STATE_ENABLED 不为 0' })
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
      sendJson(res, 503, { ok: false, error: 'Attention Engine 未启用，设置 ORCA_RUNTIME_ENABLED=1 启用 Persistent Context Runtime，且 ORCA_ATTENTION_ENABLED 不为 0' })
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

  /**
   * 命令发送端点：POST /api/chat
   * Body: { text: string }
   * 行为：发射 dashboard/message；Runtime 启用时由 dashboard-adapter 发布到 EventBus。
   * 前端通过 SSE /api/stream 接收 orca/dashboard-reply 事件。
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
    ctx.emit('dashboard/message', { text, id, sessionId: clientSession, device })
    ctx.logger.info('[dashboard-chat] 收到消息: %s', text.slice(0, 60))

    sendJson(res, 202, { ok: true, id, status: 'processing' })
  }

  /**
   * Local external-adapter ingress. The copied ORCA QQ bridge uses this endpoint
   * so its transport process can remain independent from DSH and still publish
   * the same normalized envelope into ORCA's EventBus.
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
   * 前端 EventSource 连接此端点，接收 Orca 内部事件推送。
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

    // 订阅 orca 内部事件（source=orca 的事件，包括 dashboard-reply）
    const unsubscribe = bus.subscribe({ minPriority: 1 }, (event: unknown) => {
      const ev = event as { source?: string; type?: string; data?: Record<string, unknown> }
      if (ev.source === 'orca') {
        res.write(`event: orca\ndata: ${JSON.stringify(ev)}\n\n`)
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
      sendJson(res, 503, { ok: false, error: 'EventBus 未启用，设置 ORCA_RUNTIME_ENABLED=1 启用 Persistent Context Runtime' })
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
    const orcaOk = true
    const agents = getInfoAgents()

    const html = `<!DOCTYPE html>
<html lang="zh">
<head>
<meta charset="utf-8">
<title>Orca — Personal Intelligence System</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700&family=Space+Mono:wght@400&display=swap" rel="stylesheet">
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

.mono-orbit-fallback { position: fixed; top: 0; left: 0; width: 56px; height: 56px; z-index: 1; pointer-events: none; overflow: visible; }
.mono-orbit-fallback path { fill: none; stroke: rgba(255,255,255,.78); stroke-width: 2.5; }
body[data-theme="underwater"] .mono-orbit-fallback { display: none; }
body.shader-ready .mono-orbit-fallback { display: none; }
body[data-core-ready="true"] .mono-orbit-fallback .fallback-arcs { animation: fallbackOrbit 38s linear infinite; transform-origin: 28px 28px; }
body[data-thinking="true"] .mono-orbit-fallback .fallback-arcs { animation-duration: 6s; }
@keyframes fallbackOrbit { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { body[data-core-ready="true"] .mono-orbit-fallback .fallback-arcs { animation: none; } }

body[data-theme="orca-prime"] .core-wrap,
body:not([data-theme]) .core-wrap { visibility: hidden; }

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

/* Theme entry remains available for future visual packs. Orca Prime is the
   only currently installed theme. */
.tpicker { position: fixed; top: 20px; right: 20px; z-index: 9999; display: flex; flex-direction: column; align-items: flex-end; }
.tbtn { width: 40px; height: 40px; border-radius: 50%; background: rgba(0,0,0,.72); border: 1px solid rgba(255,255,255,.14); cursor: pointer; display: flex; align-items: center; justify-content: center; font-size: 17px; color: var(--muted); transition: all .25s ease; box-shadow: 0 2px 20px rgba(0,0,0,.5); }
.tbtn:hover { border-color: rgba(255,255,255,.32); color: var(--text); transform: scale(1.06); }
.tmenu { position: absolute; top: 50px; right: 0; background: rgba(0,0,0,.92); border: 1px solid rgba(255,255,255,.1); border-radius: 10px; padding: 8px; min-width: 150px; box-shadow: 0 8px 40px rgba(0,0,0,.7); opacity: 0; pointer-events: none; transform: translateY(-8px) scale(.96); transition: all .2s ease; }
.tmenu.open { opacity: 1; pointer-events: auto; transform: translateY(0) scale(1); }
.titem { display: flex; align-items: center; gap: 10px; padding: 9px 12px; border-radius: 8px; cursor: pointer; font-size: 12px; color: var(--muted); transition: all .15s ease; white-space: nowrap; }
.titem:hover, .titem.active { background: rgba(255,255,255,.06); color: var(--text); }
.tdot { width: 8px; height: 8px; border-radius: 50%; background: #fff; flex-shrink: 0; }

/* ---- Theme: Orca Prime (default) ---- */
body[data-theme="orca-prime"],
body:not([data-theme]) {
  --bg: #050505;
  --text: #f2f2f2;
  --muted: #929292;
  --dim: #414141;
  --accent: #ffffff;
  --cyan: #cccccc;
  --green: #dddddd;
  --amber: #aaaaaa;
}

body[data-theme="underwater"] {
  --bg: #0b0f1a;
  --text: #e8eeff;
  --muted: #8899bb;
  --dim: #3d4f6a;
  --accent: #7dd3fc;
  --cyan: #22d3ee;
  --green: #4ade80;
  --amber: #f59e0b;
}

body[data-theme="underwater"] .t-cyan > b { color: #22d3ee; filter: drop-shadow(0 0 8px #22d3ee) drop-shadow(0 0 22px rgba(34,211,238,.45)); }
body[data-theme="underwater"] .t-blue > b { color: #7dd3fc; filter: drop-shadow(0 0 8px #7dd3fc) drop-shadow(0 0 22px rgba(125,211,252,.45)); }
body[data-theme="underwater"] .t-pink > b { color: #f472b6; filter: drop-shadow(0 0 8px #f472b6) drop-shadow(0 0 22px rgba(244,114,182,.35)); }
body[data-theme="underwater"] .t-white > b { color: rgba(230,240,255,.7); text-shadow: 0 0 12px rgba(255,255,255,.9), 0 0 34px rgba(125,211,252,.55); }
body[data-theme="underwater"] .ambient::before {
  background: conic-gradient(from 200deg at 55% 40%, transparent 0deg, rgba(125,211,252,.035) 55deg, rgba(99,179,237,.06) 90deg, rgba(167,139,250,.04) 130deg, transparent 170deg);
}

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
.conversation-page.active { display: flex; }
.conversation-shell { width: min(720px, 100%); height: min(72vh, 680px); display: flex; flex-direction: column; position: relative; padding: 28px 30px 24px; border: 1px solid rgba(125,211,252,.18); background: linear-gradient(145deg, rgba(125,211,252,.055), rgba(255,255,255,.018) 45%, rgba(255,255,255,.006)); box-shadow: 0 28px 90px rgba(0,0,0,.28), inset 0 1px 0 rgba(255,255,255,.05); opacity: 0; transform: translateY(22px); transition: opacity .7s ease, transform .9s cubic-bezier(.2,.8,.2,1); }
.conversation-page.active .conversation-shell { opacity: 1; transform: translateY(0); }
.conversation-label { display: flex; justify-content: space-between; align-items: center; padding-bottom: 14px; border-bottom: 1px solid rgba(255,255,255,.09); color: var(--dim); font: 10px var(--mono); letter-spacing: .16em; text-transform: uppercase; }
.conversation-label strong { color: var(--accent); font-weight: 400; }
.conversation-actions { display: flex; align-items: center; gap: 10px; }
.conversation-collapse { padding: 5px 9px; border: 1px solid rgba(125,211,252,.22); border-radius: 5px; background: rgba(125,211,252,.055); color: var(--muted); font: 9px var(--mono); letter-spacing: .06em; cursor: pointer; }
.conversation-collapse:hover { border-color: rgba(125,211,252,.48); color: var(--accent); background: rgba(125,211,252,.11); }
.conversation-shell .chat-thread { flex: 1; min-height: 0; max-height: none; margin: 18px 0; padding: 4px 3px; overflow-y: auto; opacity: 1; scrollbar-width: thin; scrollbar-color: rgba(125,211,252,.3) transparent; }
.conversation-shell .chat-close { top: 22px; right: 26px; opacity: 1; pointer-events: auto; }
.conversation-shell .cmd { flex: 0 0 auto; margin-top: 0; opacity: 1; animation: none; }
.conversation-shell .cmd-hints { display: none; }
.conversation-shell .cmd-field { background: rgba(5,10,20,.62); }

body[data-theme="orca-prime"] .conversation-shell,
body:not([data-theme]) .conversation-shell { border: 0; background: transparent; box-shadow: none; }
body[data-theme="orca-prime"] .conversation-shell::before,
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
body[data-theme="orca-prime"] .conversation-shell > :not(.chat-close),
body:not([data-theme]) .conversation-shell > :not(.chat-close) { position: relative; z-index: 1; }
body[data-theme="orca-prime"] .conversation-shell .chat-close,
body:not([data-theme]) .conversation-shell .chat-close { z-index: 2; }
body[data-theme="orca-prime"] .conversation-shell .cmd-field,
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
body[data-theme="orca-prime"] .conversation-shell .cmd-field:focus-within,
body:not([data-theme]) .conversation-shell .cmd-field:focus-within { background-color: rgba(255,255,255,.025); filter: brightness(1.25); box-shadow: none; }

/* ---- Orca Prime: strip all blue tints to pure grayscale ---- */
body[data-theme="orca-prime"] .cmd-field:focus-within,
body:not([data-theme]) .cmd-field:focus-within {
  border-color: rgba(255,255,255,.18);
  background: rgba(255,255,255,.022);
  box-shadow: none;
}
body[data-theme="orca-prime"] .conversation-shell .chat-thread,
body:not([data-theme]) .conversation-shell .chat-thread {
  scrollbar-color: rgba(255,255,255,.18) transparent;
}
body[data-theme="orca-prime"] .conversation-shell .chat-thread::-webkit-scrollbar-thumb,
body:not([data-theme]) .conversation-shell .chat-thread::-webkit-scrollbar-thumb {
  background: rgba(255,255,255,.14);
  border-radius: 0;
}
body[data-theme="orca-prime"] .conversation-shell .chat-thread::-webkit-scrollbar-track,
body:not([data-theme]) .conversation-shell .chat-thread::-webkit-scrollbar-track {
  background: transparent;
}
body[data-theme="orca-prime"] .conversation-collapse,
body:not([data-theme]) .conversation-collapse {
  border-color: rgba(255,255,255,.16);
  background: transparent;
  color: var(--muted);
}
body[data-theme="orca-prime"] .conversation-collapse:hover,
body:not([data-theme]) .conversation-collapse:hover {
  border-color: rgba(255,255,255,.38);
  color: var(--text);
  background: rgba(255,255,255,.04);
}
body[data-theme="orca-prime"] .focus-panel,
body:not([data-theme]) .focus-panel {
  border: 1px solid rgba(255,255,255,.1);
  background: transparent;
  box-shadow: none;
}
body[data-theme="orca-prime"] .focus-state,
body:not([data-theme]) .focus-state {
  border-color: rgba(255,255,255,.16);
  color: var(--text);
}
body[data-theme="orca-prime"] .focus-state.thinking,
body:not([data-theme]) .focus-state.thinking,
body[data-theme="orca-prime"] .focus-state.cognition,
body:not([data-theme]) .focus-state.cognition,
body[data-theme="orca-prime"] .focus-state.acting,
body:not([data-theme]) .focus-state.acting,
body[data-theme="orca-prime"] .focus-state.waiting,
body:not([data-theme]) .focus-state.waiting {
  border-color: rgba(255,255,255,.28);
  color: var(--text);
}
body[data-theme="orca-prime"] .budget-ring,
body:not([data-theme]) .budget-ring {
  border-color: rgba(255,255,255,.14);
  border-right-color: var(--text);
  color: var(--text);
}

/* ══════════════════════════════════════════════
   Orca Prime — comprehensive monochrome polish
   All rules scoped to [data-theme="orca-prime"]
   or body:not([data-theme]) to avoid bleeding
   into Underwater or future themes.
   ══════════════════════════════════════════════ */

/* Core orb — white sonar rings, white dot, no cyan glow */
body[data-theme="orca-prime"] .cdot,
body:not([data-theme]) .cdot {
  box-shadow: 0 0 22px rgba(255,255,255,.55), 0 0 56px rgba(255,255,255,.12);
}
body[data-theme="orca-prime"] .cring,
body:not([data-theme]) .cring { stroke: rgba(255,255,255,.7); }
body[data-theme="orca-prime"] .orb-line,
body:not([data-theme]) .orb-line {
  background: linear-gradient(to bottom, rgba(255,255,255,.14), transparent);
}
body[data-theme="orca-prime"] .orb-dot,
body:not([data-theme]) .orb-dot {
  background: rgba(255,255,255,.5);
  box-shadow: none;
}

/* Pill cards — no gradient fill, no cyan shimmer */
body[data-theme="orca-prime"] .pill,
body:not([data-theme]) .pill {
  background: transparent;
  border-color: rgba(255,255,255,.09);
  box-shadow: none;
  backdrop-filter: none;
}
body[data-theme="orca-prime"] .pill::before,
body:not([data-theme]) .pill::before { display: none; }
body[data-theme="orca-prime"] .pill:hover,
body:not([data-theme]) .pill:hover {
  border-color: rgba(255,255,255,.2);
  box-shadow: none;
}
body[data-theme="orca-prime"] .pill-badge,
body:not([data-theme]) .pill-badge {
  background: transparent;
  border: 1px solid rgba(255,255,255,.14);
  color: var(--muted);
}

/* Strip stat bar — transparent, no blur */
body[data-theme="orca-prime"] .strip,
body:not([data-theme]) .strip {
  background: transparent;
  box-shadow: none;
  backdrop-filter: none;
  border-color: rgba(255,255,255,.07);
}

/* Cmd field — dark fill, white border, no cyan on focus */
body[data-theme="orca-prime"] .cmd-field,
body:not([data-theme]) .cmd-field {
  background: rgba(0,0,0,.38);
  border-color: rgba(255,255,255,.1);
  box-shadow: none;
  border-radius: 0;
}
body[data-theme="orca-prime"] .cmd-field:focus-within,
body:not([data-theme]) .cmd-field:focus-within {
  border-color: rgba(255,255,255,.26);
  background: rgba(255,255,255,.018);
  box-shadow: none;
  filter: none;
}

/* Chat messages — user bubble white/faint, orca transparent */
body[data-theme="orca-prime"] .chat-msg.user,
body:not([data-theme]) .chat-msg.user {
  background: rgba(255,255,255,.08);
  border-color: rgba(255,255,255,.18);
}
body[data-theme="orca-prime"] .chat-msg.orca,
body:not([data-theme]) .chat-msg.orca {
  background: transparent;
  border-color: rgba(255,255,255,.07);
}

/* Chat scroll */
body[data-theme="orca-prime"] body.chat-mode .chat-thread,
body:not([data-theme]) body.chat-mode .chat-thread {
  scrollbar-color: rgba(255,255,255,.14) transparent;
}

/* Agent dots — white pulse instead of green/amber */
body[data-theme="orca-prime"] .agent-dot.on,
body:not([data-theme]) .agent-dot.on {
  background: rgba(255,255,255,.88);
  box-shadow: 0 0 7px rgba(255,255,255,.5);
  animation: monoAgentPulse 2.5s ease-in-out infinite;
}
body[data-theme="orca-prime"] .agent-dot.idle,
body:not([data-theme]) .agent-dot.idle {
  background: rgba(255,255,255,.32);
  box-shadow: none;
}
body[data-theme="orca-prime"] .agent-slabel.on,
body:not([data-theme]) .agent-slabel.on { color: var(--text); }
body[data-theme="orca-prime"] .agent-slabel.idle,
body:not([data-theme]) .agent-slabel.idle { color: var(--muted); }

@keyframes monoAgentPulse {
  0%, 100% { box-shadow: 0 0 5px rgba(255,255,255,.35); }
  50%       { box-shadow: 0 0 13px rgba(255,255,255,.65); }
}

/* Activity avatars — no colored bg */
body[data-theme="orca-prime"] .act-av-g,
body[data-theme="orca-prime"] .act-av-c,
body[data-theme="orca-prime"] .act-av-a,
body[data-theme="orca-prime"] .act-av-ac,
body:not([data-theme]) .act-av-g,
body:not([data-theme]) .act-av-c,
body:not([data-theme]) .act-av-a,
body:not([data-theme]) .act-av-ac {
  background: rgba(255,255,255,.04);
}

/* Memory ocean — white/grey paths and nodes */
body[data-theme="orca-prime"] .mp-1,
body[data-theme="orca-prime"] .mp-2,
body[data-theme="orca-prime"] .mp-3,
body[data-theme="orca-prime"] .mp-4,
body:not([data-theme]) .mp-1,
body:not([data-theme]) .mp-2,
body:not([data-theme]) .mp-3,
body:not([data-theme]) .mp-4 { stroke: rgba(255,255,255,.28); }
body[data-theme="orca-prime"] .mp-x,
body:not([data-theme]) .mp-x  { stroke: rgba(255,255,255,.05); }

body[data-theme="orca-prime"] .mn-1,
body[data-theme="orca-prime"] .mn-2,
body[data-theme="orca-prime"] .mn-3,
body[data-theme="orca-prime"] .mn-4,
body:not([data-theme]) .mn-1,
body:not([data-theme]) .mn-2,
body:not([data-theme]) .mn-3,
body:not([data-theme]) .mn-4 {
  background: rgba(255,255,255,.72);
  box-shadow: 0 0 10px rgba(255,255,255,.28);
}
body[data-theme="orca-prime"] .mem-ctr,
body:not([data-theme]) .mem-ctr {
  background: rgba(255,255,255,.88);
  box-shadow: 0 0 16px rgba(255,255,255,.32);
}

/* Status bar — fully transparent */
body[data-theme="orca-prime"] .sbar,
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
.chat-msg.orca { align-self: flex-start; background: rgba(255,255,255,.045); }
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
.sbar::before { content: 'ORCA'; margin-right: 26px; color: var(--text); font-family: var(--mono); font-size: 12px; letter-spacing: .18em; }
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
</head>
<body>

<!-- Ambient light beams -->
<div class="ambient"></div>

<canvas class="underwater-canvas" id="underwaterCanvas" aria-hidden="true"></canvas>
<svg class="mono-orbit-fallback" viewBox="0 0 56 56" aria-hidden="true"><g class="fallback-arcs"><path d="M 49 28 A 21 21 0 0 1 34 48"/><path d="M 22 49 A 21 21 0 0 1 7 28"/><path d="M 9 17 A 21 21 0 0 1 38 10"/></g></svg>

<!-- Scan line texture -->
<div class="scanlines"></div>

<div class="snap-viewport">
  <!-- PAGE 1: ORCA main interface -->
  <div class="page">
    <div class="wrap">
      <section class="hero">
        <div class="hero-identity">
          <div class="hero-eyebrow">Personal Intelligence System</div>
          <h1 class="hero-title"><span class="hero-word">ORCA</span></h1>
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
            <div class="strip-item"><div class="strip-n" id="hero-core">${orcaOk ? 'Online' : 'Offline'}</div><div class="strip-l">Core</div></div>
            <div class="strip-sep"></div>
            <div class="strip-item"><div class="strip-n" id="hero-lastseen">${state.feishu.lastMessageAt ? relTime(state.feishu.lastMessageAt) : '—'}</div><div class="strip-l">Last seen</div></div>
          </div>
        </div>
        <div class="hero-chat" id="heroChat">
          <div class="cmd">
            <div class="cmd-field" id="cmdFld"><div class="cmd-icon">⬡</div><input type="text" class="cmd-input" placeholder="Ask Orca anything…" id="cmdIn" autocomplete="off" spellcheck="false"></div>
            <div class="cmd-hints"><span class="cmd-h"><kbd>↵</kbd> Send</span><span class="cmd-h"><kbd>Ctrl K</kbd> Focus</span><span class="cmd-h"><kbd>Esc</kbd> Clear</span></div>
          </div>
        </div>
      </section>
    </div>
  </div>

  <!-- PAGE 2: Conversation workspace -->
  <div class="page conversation-page" id="conversationPage">
    <section class="conversation-shell" aria-label="Conversation">
      <div class="conversation-label"><strong>ORCA / CONVERSATION</strong><div class="conversation-actions"><span id="conversation-state">READY</span><button class="conversation-collapse" id="conversationCollapse" type="button">收起</button></div></div>
      <div class="chat-thread" id="chatThread" aria-live="polite"></div>
      <button class="chat-close" id="chatClose" type="button" title="Close conversation" aria-label="Close conversation">×</button>
      <div class="cmd">
        <div class="cmd-field"><div class="cmd-icon">⬡</div><input type="text" class="cmd-input" placeholder="Ask Orca anything…" id="conversationCmdIn" autocomplete="off" spellcheck="false"></div>
      </div>
    </section>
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

<!-- Theme picker: only the currently installed Orca Prime theme is listed. -->
<div class="tpicker">
  <button class="tbtn" id="tBtn" title="Switch theme" aria-label="Switch theme">◈</button>
  <div class="tmenu" id="tMenu">
    <div class="titem active" data-theme="orca-prime"><div class="tdot"></div>Orca Prime / Mono</div>
    <div class="titem" data-theme="underwater"><div class="tdot" style="background:#7dd3fc;box-shadow:0 0 6px #7dd3fc"></div>Orca Underwater</div>
  </div>
</div>

<!-- Status bar — fixed bottom, above snap viewport -->
<div class="sbar">
  <div class="sbar-l">
    <div class="sbar-i">
      <div class="sbar-pip" id="sb-pip-orca"></div>
      <span id="sb-txt-orca">Orca ${orcaOk ? 'active' : 'inactive'}</span>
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

<script>
document.addEventListener('DOMContentLoaded', function() {
  /* ─── Helpers ─── */
  var $ = function(id) { return document.getElementById(id) }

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
  var savedTheme = localStorage.getItem('orca-theme')
  if (savedTheme === 'orca-prime' || savedTheme === 'underwater') applyTheme(savedTheme, false)
  tBtn && tBtn.addEventListener('click', function(e) {
    e.stopPropagation()
    tMenu && tMenu.classList.toggle('open')
  })
  document.addEventListener('click', function() { tMenu && tMenu.classList.remove('open') })
  tMenu && tMenu.querySelectorAll('.titem').forEach(function(item) {
    item.addEventListener('click', function(e) {
      e.stopPropagation()
      applyTheme(item.dataset.theme || 'orca-prime', true)
      tMenu && tMenu.classList.remove('open')
    })
  })
  function applyTheme(theme, save) {
    if (theme !== 'orca-prime' && theme !== 'underwater') return
    document.body.setAttribute('data-theme', theme)
    if (save) localStorage.setItem('orca-theme', theme)
    tMenu && tMenu.querySelectorAll('.titem').forEach(function(it) { it.classList.toggle('active', it.dataset.theme === theme) })
    if (typeof setUnderwaterTheme === 'function') setUnderwaterTheme(theme === 'underwater')
  }

  /* ─── Status bar & hero live update ─── */
  async function refreshStatus() {
    try {
      var r = await fetch('/api/runtime/state')
      if (!r.ok) return
      var d = await r.json()
      var runtime = d.state || {}
      var agents = runtime.agents || []

      var heroAgents = $('hero-agents')
      var heroCore = $('hero-core')
      var heroLastseen = $('hero-lastseen')
      if (heroAgents) heroAgents.textContent = String(agents.length)
      if (heroCore) heroCore.textContent = 'Online'
      if (heroLastseen) heroLastseen.textContent = runtime.mode || 'idle'

      var orcaPip = $('sb-pip-orca')
      var orcaTxt = $('sb-txt-orca')
      var recvPip = $('sb-pip-receiver')
      var recvTxt = $('sb-txt-receiver')
      var feishuPip = $('sb-pip-feishu')
      var feishuTxt = $('sb-txt-feishu')

      if (orcaPip) orcaPip.className = 'sbar-pip l'
      if (orcaTxt) orcaTxt.textContent = 'Runtime active'
      if (recvPip) recvPip.className = 'sbar-pip l'
      if (recvTxt) recvTxt.textContent = 'Event stream ready'
      if (feishuPip) feishuPip.className = 'sbar-pip ' + (runtime.cognition && runtime.cognition.active ? 'l' : 'n')
      if (feishuTxt) feishuTxt.textContent = runtime.cognition && runtime.cognition.active ? 'Cognition active' : 'Cognition idle'

      var agentCount = $('agent-count')
      if (agentCount) agentCount.textContent = String(agents.length)

      renderAgentList(agents)
      renderFocus(runtime)
    } catch (_) {}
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
  var conversationCollapse = $('conversationCollapse')
  fld && fld.addEventListener('click', function() { inp && inp.focus() })
  chatClose && chatClose.addEventListener('click', function() {
    closeConversation()
  })
  conversationCollapse && conversationCollapse.addEventListener('click', function() {
    closeConversation()
  })
  conversationInp && conversationInp.addEventListener('keydown', function(e) {
    if (e.key !== 'Enter' || !conversationInp.value.trim() || !inp) return
    inp.value = conversationInp.value
    conversationInp.value = ''
    inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
  document.addEventListener('keydown', function(e) {
    if ((e.ctrlKey || e.metaKey) && e.key === 'k') { e.preventDefault(); inp && inp.focus() }
    if (e.key === 'Escape' && document.activeElement === inp) { inp.value = ''; inp.blur() }
  })

  inp && inp.addEventListener('keydown', async function(e) {
    if (e.key !== 'Enter' || !inp.value.trim()) return
    var text = inp.value.trim()
    inp.value = ''

    var id = 'msg-' + Date.now()
    var dashboardSessionId = ''
    var dashboardDevice = 'unknown'
    try {
      dashboardSessionId = sessionStorage.getItem('orca-session-id') || ''
      if (!dashboardSessionId) {
        dashboardSessionId = 'client-' + Math.random().toString(36).slice(2)
        sessionStorage.setItem('orca-session-id', dashboardSessionId)
      }
    } catch (_) {}
    try {
      var ua = navigator.userAgent || ''
      var touch = navigator.maxTouchPoints || 0
      if (/iPad|Android(?!.*Mobile)|Tablet/i.test(ua)) dashboardDevice = 'tablet'
      else if (/Android|iPhone|iPod|Mobile/i.test(ua) || (touch > 1 && window.innerWidth < 800)) dashboardDevice = 'mobile'
      else dashboardDevice = 'desktop'
    } catch (_) {}
    enterChatMode()
    appendChatMessage(id + '-user', 'user', text)
    appendChatMessage(id, 'orca pending', 'Orca is thinking…')
    appendActivity('◉', 'act-av-g', esc(text), 'sending…', id)

    try {
      var r = await fetch('/api/runtime/commands', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: text, id: id, sessionId: dashboardSessionId || undefined, device: dashboardDevice }),
      })
      if (!r.ok) throw new Error('chat failed')
    } catch (_) {
      updateActivity(id, '◌', 'act-av-a', esc(text), 'send failed')
      updateChatMessage(id, 'orca', 'Message could not be sent. Please try again.')
    }
  })

  function enterChatMode() {
    document.body.classList.add('chat-mode')
    var conversationPage = $('conversationPage')
    if (conversationPage) conversationPage.classList.add('active')
    refreshVisiblePages()
    resetConversationIdle()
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
    var finishClose = function() {
      document.body.classList.remove('chat-mode')
      if (conversationPage) conversationPage.classList.remove('active')
      refreshVisiblePages()
      currentPage = 0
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

  /* Three.js + GLSL underwater layer. It is isolated from chat layout and
     falls back to the CSS background when WebGL or the CDN is unavailable. */
  var underwaterCanvas = $('underwaterCanvas')
  var underwaterRenderer = null
  var underwaterMaterial = null
  var underwaterFrame = 0
  var underwaterPulseStart = -Infinity
  var lastUnderwaterPulseAt = -Infinity
  var underwaterPulsePending = false
  var underwaterReducedMotion = false
  var underwaterThinking = false
  var underwaterTheme = false
  var cognitionCoreReady = false
  var thinkingStartedAt = 0
  var thinkingElapsedAtEnd = 0
  var thinkingLevelFrom = 0
  var thinkingLevelTo = 0
  var thinkingLevelStartedAt = -Infinity
  var thinkingLevelDuration = 0
  var monochromeWaveCanvas = null
  var monochromeWaveFrame = 0
  var monochromeWaveResizeHandler = null
  function setUnderwaterTheme(active) {
    underwaterTheme = active
    if (underwaterMaterial && underwaterMaterial.uniforms.uTheme) underwaterMaterial.uniforms.uTheme.value = active ? 1 : 0
  }
  setUnderwaterTheme(document.body.getAttribute('data-theme') === 'underwater')
  function triggerUnderwaterPulse() {
    if (!underwaterCanvas || underwaterReducedMotion) return
    var now = performance.now()
    if (underwaterTheme && now - lastUnderwaterPulseAt < 5000) return
    lastUnderwaterPulseAt = now
    underwaterPulsePending = true
    if (underwaterMaterial) {
      underwaterPulseStart = now
      underwaterPulsePending = false
    }
  }
  function triggerMonochromeComponentWave() {
    if (underwaterTheme || underwaterReducedMotion) return
    if (monochromeWaveFrame) window.cancelAnimationFrame(monochromeWaveFrame)
    if (monochromeWaveResizeHandler) window.removeEventListener('resize', monochromeWaveResizeHandler)
    monochromeWaveResizeHandler = null
    if (monochromeWaveCanvas && monochromeWaveCanvas.parentNode) monochromeWaveCanvas.parentNode.removeChild(monochromeWaveCanvas)
    monochromeWaveCanvas = null

    var originX = 28
    var originY = 28
    var duration = 2700
    var ratio = Math.min(window.devicePixelRatio || 1, 1.5)
    var canvas = document.createElement('canvas')
    var context = canvas.getContext('2d')
    if (!context) return
    monochromeWaveCanvas = canvas
    canvas.setAttribute('aria-hidden', 'true')
    canvas.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;z-index:99;pointer-events:none;'
    document.body.appendChild(canvas)

    var points = []
    var glyphs = []
    var maxDistance = Math.hypot(Math.max(originX, window.innerWidth - originX), Math.max(originY, window.innerHeight - originY))
    function whiteTone(value) {
      var parts = String(value || '').match(/[\d.]+/g)
      if (!parts || parts.length < 3) return false
      var r = Number(parts[0]), g = Number(parts[1]), b = Number(parts[2])
      var alpha = parts.length > 3 ? Number(parts[3]) : 1
      return alpha > .035 && Math.min(r, g, b) > 112 && Math.max(r, g, b) - Math.min(r, g, b) < 100
    }
    function addLine(x1, y1, x2, y2) {
      var length = Math.hypot(x2 - x1, y2 - y1)
      var steps = Math.max(1, Math.ceil(length / 2.5))
      for (var i = 0; i <= steps; i++) {
        var t = i / steps
        var x = x1 + (x2 - x1) * t
        var y = y1 + (y2 - y1) * t
        points.push({ x: x, y: y, distance: Math.hypot(x - originX, y - originY) })
      }
    }
    function collectGeometry() {
      points = []
      glyphs = []
      var elements = document.querySelectorAll('body *')
      Array.prototype.forEach.call(elements, function(el) {
        if (el === canvas || el === underwaterCanvas || el.matches('.ambient, .scanlines, .mono-orbit-fallback')) return
        var style = window.getComputedStyle(el)
        if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) < .04) return
        var rect = el.getBoundingClientRect()
        if (rect.width < 1 || rect.height < 1) return

        ;['Top', 'Right', 'Bottom', 'Left'].forEach(function(side) {
          var width = parseFloat(style['border' + side + 'Width']) || 0
          var color = style['border' + side + 'Color']
          if (width <= 0 || style['border' + side + 'Style'] === 'none' || !whiteTone(color)) return
          if (side === 'Top') addLine(rect.left, rect.top + width / 2, rect.right, rect.top + width / 2)
          else if (side === 'Right') addLine(rect.right - width / 2, rect.top, rect.right - width / 2, rect.bottom)
          else if (side === 'Bottom') addLine(rect.left, rect.bottom - width / 2, rect.right, rect.bottom - width / 2)
          else addLine(rect.left + width / 2, rect.top, rect.left + width / 2, rect.bottom)
        })

        if (el.matches('.conversation-shell')) {
          var corner = 28
          addLine(rect.left, rect.top, rect.left + corner, rect.top)
          addLine(rect.left, rect.top, rect.left, rect.top + corner)
          addLine(rect.right - corner, rect.top, rect.right, rect.top)
          addLine(rect.right, rect.top, rect.right, rect.top + corner)
          addLine(rect.left, rect.bottom - corner, rect.left + corner, rect.bottom)
          addLine(rect.left, rect.bottom - corner, rect.left, rect.bottom)
          addLine(rect.right - corner, rect.bottom, rect.right, rect.bottom)
          addLine(rect.right, rect.bottom - corner, rect.right, rect.bottom)
        } else if (el.matches('.conversation-shell .cmd-field')) {
          addLine(rect.left, rect.top, rect.left + 18, rect.top)
          addLine(rect.left, rect.top, rect.left, rect.top + 12)
          addLine(rect.right - 18, rect.top, rect.right, rect.top)
          addLine(rect.right, rect.top, rect.right, rect.top + 12)
          addLine(rect.left, rect.bottom, rect.right, rect.bottom)
        }

        Array.prototype.forEach.call(el.childNodes, function(node) {
          if (node.nodeType !== 3 || !node.nodeValue || !node.nodeValue.trim() || !whiteTone(style.color)) return
          var range = document.createRange()
          var offset = 0
          Array.from(node.nodeValue).forEach(function(char) {
            range.setStart(node, offset)
            range.setEnd(node, offset + char.length)
            offset += char.length
            var glyphRect = range.getBoundingClientRect()
            if (!glyphRect.width || !glyphRect.height) return
            glyphs.push({
              char: char,
              x: glyphRect.left + glyphRect.width / 2,
              y: glyphRect.top + glyphRect.height / 2,
              distance: Math.hypot(glyphRect.left + glyphRect.width / 2 - originX, glyphRect.top + glyphRect.height / 2 - originY),
              font: style.font || style.fontWeight + ' ' + style.fontSize + ' ' + style.fontFamily,
              size: parseFloat(style.fontSize) || 12,
            })
          })
        })
      })

      var svgLines = document.querySelectorAll('svg path, svg line, svg polyline, svg polygon, svg circle, svg ellipse, svg rect')
      Array.prototype.forEach.call(svgLines, function(shape) {
        if (shape.closest('.mono-orbit-fallback')) return
        var style = window.getComputedStyle(shape)
        if (!whiteTone(style.stroke) || (parseFloat(style.strokeWidth) || 0) <= 0 || typeof shape.getTotalLength !== 'function' || typeof shape.getPointAtLength !== 'function') return
        try {
          var length = shape.getTotalLength()
          var matrix = shape.getScreenCTM()
          if (!matrix || !length) return
          var steps = Math.max(1, Math.ceil(length / 2.5))
          for (var i = 0; i <= steps; i++) {
            var local = shape.getPointAtLength(length * i / steps)
            var screen = local.matrixTransform(matrix)
            points.push({ x: screen.x, y: screen.y, distance: Math.hypot(screen.x - originX, screen.y - originY) })
          }
        } catch (_) {}
      })
    }
    function resizeCanvas() {
      ratio = Math.min(window.devicePixelRatio || 1, 1.5)
      canvas.width = Math.round(window.innerWidth * ratio)
      canvas.height = Math.round(window.innerHeight * ratio)
      context.setTransform(ratio, 0, 0, ratio, 0, 0)
    }
    resizeCanvas()
    collectGeometry()
    monochromeWaveResizeHandler = function() {
      if (monochromeWaveCanvas !== canvas) return
      resizeCanvas()
      maxDistance = Math.hypot(Math.max(originX, window.innerWidth - originX), Math.max(originY, window.innerHeight - originY))
      collectGeometry()
    }
    window.addEventListener('resize', monochromeWaveResizeHandler)
    var startedAt = performance.now()
    function frame(now) {
      if (monochromeWaveCanvas !== canvas) return
      var elapsed = now - startedAt
      var progress = Math.min(elapsed / duration, 1)
      var eased = progress * progress * (3 - 2 * progress)
      var waveRadius = eased * maxDistance
      var envelope = Math.min(1, elapsed / 120) * Math.min(1, (duration - elapsed) / 400)
      context.clearRect(0, 0, window.innerWidth, window.innerHeight)

      // ── Layer 1: radial background glow from origin ──
      var burstAlpha = Math.max(0, (1 - progress * 1.6)) * envelope * .38
      if (burstAlpha > .004) {
        var burstGrad = context.createRadialGradient(originX, originY, 0, originX, originY, waveRadius * .9 + 60)
        burstGrad.addColorStop(0, 'rgba(255,255,255,' + Math.min(burstAlpha * 1.4, .32) + ')')
        burstGrad.addColorStop(.3, 'rgba(255,255,255,' + Math.min(burstAlpha * .6, .14) + ')')
        burstGrad.addColorStop(1, 'rgba(255,255,255,0)')
        context.globalAlpha = 1
        context.shadowBlur = 0
        context.fillStyle = burstGrad
        context.beginPath()
        context.arc(originX, originY, waveRadius * .9 + 60, 0, Math.PI * 2)
        context.fill()
      }

      // ── Layer 2: expanding arc rings at wave front ──
      var ringAlpha = envelope * (1 - progress * .55)
      if (ringAlpha > .01 && waveRadius > 2) {
        // primary ring — bright tight
        context.globalAlpha = Math.min(ringAlpha * .9, .82)
        context.shadowColor = '#fff'
        context.shadowBlur = 18
        context.strokeStyle = 'rgba(255,255,255,' + Math.min(ringAlpha * .95, .88) + ')'
        context.lineWidth = 1.2
        context.beginPath()
        context.arc(originX, originY, waveRadius, 0, Math.PI * 2)
        context.stroke()
        // outer halo ring — wide glow
        context.globalAlpha = Math.min(ringAlpha * .45, .4)
        context.shadowBlur = 42
        context.lineWidth = 4
        context.beginPath()
        context.arc(originX, originY, waveRadius, 0, Math.PI * 2)
        context.stroke()
        // secondary trailing ring
        var trailR = waveRadius * .82
        if (trailR > 2) {
          context.globalAlpha = Math.min(ringAlpha * .22, .2)
          context.shadowBlur = 24
          context.lineWidth = 1
          context.beginPath()
          context.arc(originX, originY, trailR, 0, Math.PI * 2)
          context.stroke()
        }
      }

      // ── Layer 3: existing geometry points (borders, SVG strokes) ──
      context.shadowColor = '#fff'
      points.forEach(function(point) {
        var width = 14 + Math.min(point.distance * .009, 28)
        var delta = point.distance - waveRadius
        var strength = Math.exp(-(delta * delta) / (2 * width * width)) * envelope * (.92 - .18 * progress)
        if (strength < .02) return
        context.globalAlpha = Math.min(strength * .55, .52)
        context.shadowBlur = 24 + strength * 32
        context.fillStyle = '#fff'
        context.fillRect(point.x - 1.5, point.y - 1.5, 3, 3)
        context.globalAlpha = Math.min(strength * 1.1, .95)
        context.shadowBlur = 5 + strength * 8
        context.fillRect(point.x - .8, point.y - .8, 1.6, 1.6)
      })

      // ── Layer 4: glyph illumination ──
      var lastFont = ''
      glyphs.forEach(function(glyph) {
        var width = 20 + Math.min(glyph.distance * .007, 22)
        var delta = glyph.distance - waveRadius
        var strength = Math.exp(-(delta * delta) / (2 * width * width)) * envelope * (.92 - .18 * progress)
        if (strength < .03) return
        if (lastFont !== glyph.font) { context.font = glyph.font; lastFont = glyph.font }
        context.globalAlpha = Math.min(strength * .48, .44)
        context.shadowColor = '#fff'
        context.shadowBlur = glyph.size * (1.2 + strength * 1.4)
        context.fillStyle = '#fff'
        context.textAlign = 'center'
        context.textBaseline = 'middle'
        context.fillText(glyph.char, glyph.x, glyph.y)
        context.globalAlpha = Math.min(strength * .82, .78)
        context.shadowBlur = glyph.size * .4
        context.fillText(glyph.char, glyph.x, glyph.y)
      })
      context.globalAlpha = 1
      context.shadowBlur = 0
      if (progress < 1) monochromeWaveFrame = window.requestAnimationFrame(frame)
      else {
        canvas.parentNode && canvas.parentNode.removeChild(canvas)
        monochromeWaveCanvas = null
        monochromeWaveFrame = 0
        if (monochromeWaveResizeHandler) window.removeEventListener('resize', monochromeWaveResizeHandler)
        monochromeWaveResizeHandler = null
      }
    }
    monochromeWaveFrame = window.requestAnimationFrame(frame)
  }
  function getUnderwaterThinkingLevel(now) {
    if (thinkingLevelStartedAt === -Infinity) return thinkingLevelTo
    var progress = Math.min(Math.max((now - thinkingLevelStartedAt) / Math.max(thinkingLevelDuration, 1), 0), 1)
    if (progress >= 1) {
      thinkingLevelFrom = thinkingLevelTo
      thinkingLevelStartedAt = -Infinity
      return thinkingLevelTo
    }
    var eased = progress * progress * (3 - 2 * progress)
    return thinkingLevelFrom + (thinkingLevelTo - thinkingLevelFrom) * eased
  }
  function setUnderwaterThinking(active) {
    if (active === underwaterThinking) return
    var now = performance.now()
    var currentLevel = getUnderwaterThinkingLevel(now)
    if (active) {
      thinkingStartedAt = now
      thinkingElapsedAtEnd = 0
    } else {
      thinkingElapsedAtEnd = Math.max(0, (now - thinkingStartedAt) / 1000)
    }
    underwaterThinking = active
    thinkingLevelFrom = currentLevel
    thinkingLevelTo = active ? 1 : 0
    thinkingLevelStartedAt = now
    thinkingLevelDuration = active ? 550 : 1500
    document.body.setAttribute('data-thinking', active ? 'true' : 'false')
    if (underwaterMaterial && underwaterMaterial.uniforms.uThinking) underwaterMaterial.uniforms.uThinking.value = currentLevel
  }
  function setCognitionCoreReady(ready) {
    cognitionCoreReady = ready
    document.body.setAttribute('data-core-ready', ready ? 'true' : 'false')
    if (underwaterMaterial && underwaterMaterial.uniforms.uCoreReady) underwaterMaterial.uniforms.uCoreReady.value = ready ? 1 : 0
  }
  function initUnderwaterShader(THREE) {
    if (!underwaterCanvas || !THREE || underwaterRenderer) return
    try {
      underwaterRenderer = new THREE.WebGLRenderer({ canvas: underwaterCanvas, alpha: true, antialias: false, powerPreference: 'high-performance' })
      underwaterRenderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5))
      underwaterRenderer.setSize(window.innerWidth, window.innerHeight, false)
      var scene = new THREE.Scene()
      var camera = new THREE.Camera()
      var vertex = 'varying vec2 vUv; void main(){vUv=uv;gl_Position=vec4(position,1.0);}'
      var fragment = [
        // ── Preamble & uniforms ──
        'precision highp float; varying vec2 vUv;',
        'uniform vec2 uResolution; uniform float uTime; uniform float uPulse; uniform float uThinking; uniform float uTheme; uniform float uCoreReady; uniform float uThinkingElapsed;',
        // ── Utility functions ──
        'float ring(vec2 p,float r,float w){return smoothstep(w,0.,abs(length(p)-r));}',
        'float lseg(vec2 p,float a,float w){float c=cos(a),s=sin(a);return smoothstep(w,0.,abs(p.x*c+p.y*s));}',
        'float arc(vec2 p,float radius,float startAngle,float endAngle,float rotation,float width){float a=atan(p.y,p.x)-rotation;float r=abs(length(p)-radius);float angle=mod(a-startAngle+6.283185,6.283185);float span=mod(endAngle-startAngle+6.283185,6.283185);float mask=step(angle,span);return smoothstep(width,0.,r)*mask;}',
        'float hash(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453);}',
        'float vnoise(vec2 p){vec2 i=floor(p);vec2 f=fract(p);f=f*f*(3.-2.*f);return mix(mix(hash(i),hash(i+vec2(1.,0.)),f.x),mix(hash(i+vec2(0.,1.)),hash(i+vec2(1.,1.)),f.x),f.y);}',
        // ── Common state ──
        'void main(){float aspect=uResolution.x/uResolution.y;vec2 p=(vUv-.5)*vec2(aspect,1.);float thinkRamp=smoothstep(0.,12.,uThinkingElapsed);float idleSpeed=.165;float thinkingSpeed=mix(idleSpeed,1.02,thinkRamp);float speed=mix(idleSpeed,thinkingSpeed,uThinking);float rotation=uCoreReady*uTime*speed;float breathe=.5+.5*sin(uTime*(mix(1.2,2.3,thinkRamp*uThinking)));float thinkExtra=uThinking*thinkRamp;',
        // ── Orca Prime: 3 rotating arc segments at (28,28) + 2 fixed lines ──
        'vec2 monoCenter=vec2(aspect*(28./uResolution.x-.5),.5-28./uResolution.y);vec2 ml=p-monoCenter;vec2 monoQ=vec2(ml.x*cos(rotation)+ml.y*sin(rotation),-ml.x*sin(rotation)+ml.y*cos(rotation));',
        'float monoGeometry=arc(monoQ,.022,.12,1.72,0.,.0022)+arc(monoQ,.022,2.22,3.82,0.,.0022)+arc(monoQ,.022,4.32,5.92,0.,.0022);monoGeometry+=lseg(ml,.72,.0012)*.18+lseg(ml,-.72,.0012)*.12;',
        'float mR=length(ml);float pulseT=clamp(uPulse,0.,1.);float maxR=length(vec2(aspect*.84,.86));float waveRadius=pulseT*maxR;',
        'float mWave=exp(-pow((mR-waveRadius)/.045,2.))*sin(3.14159265*pulseT);float mBurst=exp(-pow((mR-.022)/.025,2.))*exp(-pulseT*6.);',
        'float mStatic=monoGeometry*(.12+.08*breathe+.08*thinkRamp*uThinking);float mOrdered=monoGeometry*(mWave*1.6+mBurst*1.4);float mCenter=(arc(monoQ,.022,.12,1.72,0.,.0038)+arc(monoQ,.022,2.22,3.82,0.,.0038)+arc(monoQ,.022,4.32,5.92,0.,.0038))*(.85+.35*breathe+.35*uThinking*thinkRamp);',
        'float mBright=mStatic+mOrdered+mCenter;vec3 monoColor=vec3(.008)+vec3(1.0)*mBright;',
        // ── Underwater: deep sea facility atmosphere ──
        // background vertical gradient — darker at bottom (depth), slightly lighter upper
        'float vy=vUv.y;vec3 bgColor=mix(vec3(.004,.009,.022),vec3(.007,.016,.036),smoothstep(.1,.82,vy));',
        // narrow cold light column entering from upper-left (facility window / surface refraction)
        'float lb=p.x/aspect+.26+p.y*.22;float lightBeam=exp(-lb*lb*140.)*smoothstep(0.,.72,vy)*.04;',
        // soft diffuse ambient from upper region
        'float aR=length(p-vec2(-.12*aspect,.34));float ambientL=exp(-aR*aR/.2)*.022;',
        // layered caustic noise — two octaves moving at different speeds and directions
        'float n1=vnoise(vec2(p.x*3.2+uTime*.038,p.y*2.6-uTime*.029));float n2=vnoise(vec2(p.x*5.1-uTime*.052,p.y*4.1+uTime*.041));',
        'float caustic=pow(max(0.,n1*.7+n2*.3-.38),2.2)*.026*smoothstep(.12,.58,vy)*(1.-smoothstep(0.,.42*aspect,abs(p.x)));',
        // faint structural geometry: floor, ceiling suggestion, side walls
        'float structure=smoothstep(.004,0.,abs(p.y+.26))*.036+smoothstep(.003,0.,abs(p.y-.32))*.02+(smoothstep(.004,0.,abs(p.x+.37*aspect))+smoothstep(.004,0.,abs(p.x-.37*aspect)))*.016;',
        // 6 slowly drifting suspended particles
        'float parts=0.;for(int i=0;i<6;i++){float fi=float(i);vec2 pp=vec2((hash(vec2(fi*1.37,fi*2.71))*2.-1.)*aspect*.82+sin(uTime*(.011+hash(vec2(fi+.5,.5))*.007)+fi*2.1)*.07,(hash(vec2(fi*3.17,fi*.93))*2.-1.)*.75+cos(uTime*(.009+hash(vec2(fi+.5,1.5))*.006)+fi*1.4)*.05);parts+=exp(-dot(p-pp,p-pp)/.000018)*.11*(0.48+0.52*sin(uTime*.28+fi));}',
        // orbital ring geometry — dimmed, serve as facility structure outlines
        'float wGeom=ring(p,.13,.0018)*.38+ring(p,.27,.0014)*.26+ring(p,.46,.001)*.17+ring(p,.68,.00075)*.1+lseg(p,.22,.0008)*.48+lseg(p,-.51,.0007)*.36;',
        // pulse wave for underwater (same trigger, cyan-blue color)
        'float wWaveDelta=length(p)-pulseT*maxR;float wWW=.042;',
        'float wWave2=exp(-(wWaveDelta*wWaveDelta)/(2.*wWW*wWW))*sin(3.14159265*pulseT);float wBurst2=exp(-pow(length(p)/.025,2.))*exp(-pulseT*5.);',
        'float wBright=wGeom*(.058+.02*breathe+thinkExtra*.1)+wGeom*(wWave2*.88+wBurst2*.65)+caustic+parts+structure;',
        'vec3 waterColor=bgColor+vec3(.3,.58,.9)*wBright+vec3(.18,.46,.82)*(lightBeam+ambientL);',
        'gl_FragColor=vec4(mix(monoColor,waterColor,uTheme),1.);}',
      ].join(' ')
      underwaterMaterial = new THREE.ShaderMaterial({ uniforms: { uResolution: { value: new THREE.Vector2(window.innerWidth, window.innerHeight) }, uTime: { value: 0 }, uPulse: { value: 1 }, uThinking: { value: getUnderwaterThinkingLevel(performance.now()) }, uTheme: { value: underwaterTheme ? 1 : 0 }, uCoreReady: { value: cognitionCoreReady ? 1 : 0 }, uThinkingElapsed: { value: underwaterThinking ? Math.max(0, (performance.now() - thinkingStartedAt) / 1000) : thinkingElapsedAtEnd } }, vertexShader: vertex, fragmentShader: fragment, depthWrite: false, depthTest: false })
      document.body.classList.add('shader-ready')
      scene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), underwaterMaterial))
      var resize = function() { underwaterRenderer.setSize(window.innerWidth, window.innerHeight, false); underwaterMaterial.uniforms.uResolution.value.set(window.innerWidth, window.innerHeight) }
      window.addEventListener('resize', resize)
      var render = function(now) {
        if (!underwaterRenderer || !underwaterMaterial) return
        underwaterMaterial.uniforms.uTime.value = now / 1000
        underwaterMaterial.uniforms.uPulse.value = underwaterPulseStart === -Infinity ? 1 : Math.min(Math.max((now - underwaterPulseStart) / 1900, 0), 1)
        underwaterMaterial.uniforms.uThinking.value = getUnderwaterThinkingLevel(now)
        underwaterMaterial.uniforms.uThinkingElapsed.value = underwaterThinking ? Math.max(0, (now - thinkingStartedAt) / 1000) : thinkingElapsedAtEnd
        underwaterMaterial.uniforms.uCoreReady.value = cognitionCoreReady ? 1 : 0
        underwaterRenderer.render(scene, camera)
        underwaterFrame = window.requestAnimationFrame(render)
      }
      underwaterFrame = window.requestAnimationFrame(render)
      if (underwaterPulsePending) { underwaterPulseStart = performance.now(); underwaterPulsePending = false }
      window.addEventListener('beforeunload', function() { window.cancelAnimationFrame(underwaterFrame); underwaterRenderer.dispose(); underwaterMaterial.dispose() }, { once: true })
    } catch (_) { underwaterRenderer = null; underwaterMaterial = null }
  }
  underwaterReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  if (underwaterCanvas && !underwaterReducedMotion) void import('https://cdn.jsdelivr.net/npm/three@0.170.0/build/three.module.js').then(initUnderwaterShader).catch(function() {})

  /* ─── SSE — real-time Orca replies ─── */
  var evtSrc = null
  function connectSSE() {
    if (evtSrc) evtSrc.close()
    evtSrc = new EventSource('/api/runtime/stream')
    evtSrc.addEventListener('runtime-state', function(e) {
      try {
        var runtime = JSON.parse(e.data)
        renderFocus(runtime)
        setCognitionCoreReady(runtime.cognitionCoreReady === true)
        if (runtime.cognition && runtime.cognition.active) setUnderwaterThinking(true)
      } catch (_) {}
    })
    evtSrc.addEventListener('runtime-event', function(e) {
      try {
        var ev = JSON.parse(e.data)
        if (ev.type === 'cognition.started') {
          setCognitionCoreReady(true)
          setUnderwaterThinking(true)
        } else if (ev.type === 'message.completed') {
          var replyFinished = ev.next !== 'continue' && ev.next !== 'wait'
          if (!document.body.classList.contains('chat-mode')) enterChatMode()
          var reply = ev.message && ev.message.text || 'No response received.'
          if (ev.correlationId) updateActivity(ev.correlationId, '◉', 'act-av-g', esc(reply), new Date(ev.at).toLocaleTimeString('zh-CN', { hour12: false }))
          var pendingBubble = ev.correlationId && $('chat-' + ev.correlationId)
          if (pendingBubble && pendingBubble.classList.contains('pending') && pendingBubble.parentNode) pendingBubble.parentNode.removeChild(pendingBubble)
          if (reply) appendChatMessage(ev.messageId || ev.correlationId, 'orca', reply)
          if (replyFinished) {
            setUnderwaterThinking(false)
            triggerUnderwaterPulse()
            triggerMonochromeComponentWave()
          }
        } else if (ev.type === 'message.silent' || ev.type === 'cognition.completed' || ev.type === 'cognition.failed') {
          setUnderwaterThinking(false)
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

  if (snapViewport) {
    document.addEventListener('wheel', function(e) {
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
    if (Math.abs(diff) < 1) { onDone && onDone(); return }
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
