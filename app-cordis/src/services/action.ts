/**
 * Carapace Action Executor —— 执行层实现（Phase 4.B + Phase 4.D）
 *
 * 职责：
 * - ActionHandlerRegistry 标准实现（register/unregister/get/list/size/clear）
 * - DeferredActionStore 内存实现（Phase 4.B；Phase 4.D 增加 consume(pendingId) 原子删除）
 * - ActionExecutor 服务：execute(decision) → Promise<ActionResult>
 *
 * 第一版内置 5 个 ActionHandler（按 action 一一对应）：
 * - noopHandler    (no_action)   —— 安全 no-op；success=true
 * - rememberHandler (remember)    —— 复用 infoStore；写 InfoRecord
 * - deferHandler   (defer)       —— 入队到 DeferredActionStore；不消费
 * - notifyStubHandler (notify)   —— stub：success=false + "notification handler not configured"
 * - actStubHandler (act)         —— 安全闸：未配置时 success=false；不执行任意 shell / JS / 插件
 *
 * 严格安全约束（用户决策，2026-08-27）：
 * - act handler **禁止执行任意 shell / 任意 JS / 任意插件调用**
 * - act stub 默认返回 success=false + "action handler not configured"
 * - 不允许 fake shell executor
 * - Executor 内部捕获所有 handler 异常 → 转化为 success=false ActionResult
 *
 * Phase 4.D 增加的能力：
 * - DeferredActionStore.consume(pendingId) —— 原子删除；scheduler 调用
 * - 不修改 5 个 handler；不修改 ActionExecutor；不修改 DecisionEngine
 *
 * 不做（Phase 4.B + Phase 4.D 范围外）：
 * - 排序 / 排重 / 节流
 * - 持久化（DeferredActionStore 仅 in-memory）
 * - LLM 增强
 * - scheduler 内部逻辑（由 DeferredActionScheduler plugin 负责）
 */

import { createHash, randomUUID } from 'node:crypto'
import { readFile, statfs } from 'node:fs/promises'
import { mkdir, writeFile } from 'node:fs/promises'
import { basename, extname, isAbsolute, resolve } from 'node:path'
import { arch, cpus, freemem, hostname, loadavg, platform, totalmem, uptime, userInfo } from 'node:os'
import type { ActionExecution } from '../types/action.js'
import type { CarapaceEvent } from '../types/event.js'
import type {
  ActionExecutorService,
  ActionHandler,
  ActionHandlerRegistry,
  ActionResult,
  ActionPlan,
  DeferredActionEntry,
  DeferredActionStore,
} from '../types/action.js'
import { readLocalDocument } from './document-reader.js'

// ── ActionHandlerRegistry 标准实现 ─────────────────────────────────────

/**
 * ActionHandlerRegistryImpl —— 按 action 索引 handler（Last-Write-Wins）
 *
 * - 同 action 重复 register 会覆盖（最后注册的生效）
 * - unregister 不存在不报错（fail-soft）
 */
class ActionHandlerRegistryImpl implements ActionHandlerRegistry {
  private handlers = new Map<string, ActionHandler>()

  register(handler: ActionHandler): void {
    this.handlers.set(handler.action, handler)
  }

  unregister(action: string): void {
    this.handlers.delete(action)
  }

  get(action: string): ActionHandler | undefined {
    return this.handlers.get(action)
  }

  list(): ActionHandler[] {
    return [...this.handlers.values()]
  }

  size(): number {
    return this.handlers.size
  }

  clear(): void {
    this.handlers.clear()
  }
}

/** 工厂函数：创建独立的（空）Registry；用于 R14 测试和未来配置化场景 */
export function createActionHandlerRegistry(): ActionHandlerRegistry {
  return new ActionHandlerRegistryImpl()
}

// ── DeferredActionStore 内存实现 ────────────────────────────────────────

/**
 * DeferredActionStoreImpl —— Phase 4.B + Phase 4.D pending store
 *
 * - 仅 in-memory（不持久化）
 * - 不调度（scheduler 由 DeferredActionScheduler plugin 负责）
 * - Phase 4.D 增加 consume(pendingId) 原子删除能力
 *
 * 不做：
 * - 不持久化（重启即失）
 * - 不调度（不在 store 内部做时间判断）
 * - 不做 eligibility 判定（user.status 过滤由 scheduler 负责）
 */
class DeferredActionStoreImpl implements DeferredActionStore {
  private entries = new Map<string, DeferredActionEntry>()

  enqueue(execution: ActionExecution): string {
    const pendingId = randomUUID()
    this.entries.set(pendingId, {
      pendingId,
      execution,
      queuedAt: Date.now(),
    })
    return pendingId
  }

  get(pendingId: string): DeferredActionEntry | undefined {
    return this.entries.get(pendingId)
  }

  list(): DeferredActionEntry[] {
    return [...this.entries.values()].sort((a, b) => a.queuedAt - b.queuedAt)
  }

  size(): number {
    return this.entries.size
  }

  /**
   * 消费一个 pending（原子删除）。
   *
   * Map.delete 本身是原子的；语义：consume 后同 pendingId 不再可见。
   * 如果同一 tick 内重复 consume 同一 pendingId：第二次返回 false（已删）。
   */
  consume(pendingId: string): boolean {
    return this.entries.delete(pendingId)
  }

  clear(): void {
    this.entries.clear()
  }
}

/** 工厂函数：创建独立的 DeferredActionStore；用于 R14 测试 */
export function createDeferredActionStore(): DeferredActionStore {
  return new DeferredActionStoreImpl()
}

// ── ActionResult 构造工具 ──────────────────────────────────────────────

function okResult(execution: ActionExecution, metadata?: Record<string, unknown>): ActionResult {
  const r: ActionResult = {
    success: true,
    action: execution.action,
    decisionId: execution.decisionId,
    sourceEventId: execution.sourceEventId ?? execution.eventId,
    executedAt: Date.now(),
    conversationId: execution.conversationId,
    channelSessionId: execution.channelSessionId,
    taskId: execution.taskId,
    cognitionId: execution.cognitionId,
    requestId: execution.requestId,
    generation: execution.generation,
    actionExecutionId: execution.actionExecutionId,
    intentionIds: execution.intentionIds,
  }
  if (metadata) r.metadata = metadata
  return r
}

function failResult(execution: ActionExecution, error: string): ActionResult {
  return {
    success: false,
    action: execution.action,
    decisionId: execution.decisionId,
    sourceEventId: execution.sourceEventId ?? execution.eventId,
    error,
    executedAt: Date.now(),
    conversationId: execution.conversationId,
    channelSessionId: execution.channelSessionId,
    taskId: execution.taskId,
    cognitionId: execution.cognitionId,
    requestId: execution.requestId,
    generation: execution.generation,
    actionExecutionId: execution.actionExecutionId,
    intentionIds: execution.intentionIds,
  }
}

function parseDecisionArguments(reason: string): Record<string, unknown> {
  try { const value = JSON.parse(reason); return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {} } catch { return {} }
}

// ── 内置 5 个 ActionHandler ────────────────────────────────────────────

/**
 * noopHandler —— no_action 的安全 no-op handler
 *
 * - 始终 success=true
 * - 不做任何副作用（不查 ctx / 不写文件 / 不发消息）
 * - 是默认安全 handler（用户决策：ignore action 必须真的什么都不做）
 */
export const noopHandler: ActionHandler = {
  name: 'noop',
  action: 'no_action',
  async execute(_decision: ActionExecution): Promise<ActionResult> {
    return okResult(_decision)
  },
}

/**
 * RememberActionContext —— remember handler 需要的最小依赖
 *
 * 第一版不复用整个 InfoAgent framework（避免耦合 InfoRecord envelope 校验）；
 * 直接调 JsonlInfoRecordStore.append（已有最小契约）。
 *
 * 未来可升级为完整 InfoAgent Push 模式（带 agent 选择 / 校验 / 路由）。
 */
export interface RememberActionContext {
  /** 档案室（来自 ctx.infoStore） */
  store: {
    append(record: {
      id?: string
      namespace: string
      type: string
      ts?: number
      source: string
      confidence?: number
      urgency?: 0 | 1 | 2
      payload: unknown
      ttlDays?: number
      supersedes?: string
    }): Promise<void>
  }
  /** Logger（warn 级别） */
  logger?: { warn(msg: string, ...args: unknown[]): void }
}

/**
 * rememberHandler —— remember action 的 handler
 *
 * 行为：
 * - 从 Decision 构造 InfoRecord，写入 infoStore
 * - namespace 固定 'decision-action'（与现有 food-agent 等 namespace 区分）
 * - type 固定 'decision-remember'（Phase 4.B 第一版；后续可按 ruleId 分桶）
 * - urgency = 0（静默；D-AGENT-11 默认）
 * - payload = { attentionId, ruleId, priority, reason, eventId, source, decidedAt }
 * - source = 'action-executor'
 *
 * 严格不副作用：
 * - 不修改 Decision
 * - 不调 LLM
 * - 不发飞书
 * - 写档失败 → success=false（捕获异常，不抛）
 */
export function createRememberHandler(ctx: RememberActionContext): ActionHandler {
  return {
    name: 'remember',
    action: 'remember',
    parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false },
    async execute(decision: ActionExecution): Promise<ActionResult> {
      const execution = { ...decision, actionExecutionId: decision.actionExecutionId ?? randomUUID(), arguments: decision.arguments ?? parseDecisionArguments(decision.reason), conversationId: decision.conversationId ?? 'carapace-main', sourceEventId: decision.sourceEventId ?? decision.eventId }
      try {
        const record = {
          namespace: 'decision-action',
          type: 'decision-remember',
          source: 'action-executor',
          urgency: 0 as const,
          payload: {
            attentionId: decision.attentionId,
            ruleId: decision.ruleId,
            priority: decision.priority,
            reason: decision.reason,
            eventId: decision.eventId,
            source: decision.source,
            decidedAt: decision.decidedAt,
          },
        }
        await ctx.store.append(record)
        return okResult(decision)
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err)
        ctx.logger?.warn('[action:remember] 写档失败: %s', detail)
        return failResult(decision, `remember failed: ${detail}`)
      }
    },
  }
}

/**
 * DeferActionContext —— defer handler 需要的最小依赖
 *
 * 第一版不依赖任何外部服务；仅持有一个 DeferredActionStore。
 * 外部可通过 store 参数注入自定义 store（测试用）。
 */
export interface DeferActionContext {
  /** Pending store（默认独立 in-memory 实例） */
  store?: DeferredActionStore
  /** Logger */
  logger?: { warn(msg: string, ...args: unknown[]): void }
}

/**
 * deferHandler —— defer action 的 handler
 *
 * 行为：
 * - 入队到 DeferredActionStore
 * - 返回 success=true + metadata.pendingId
 * - Phase 4.B 第一版**不消费**（仅记录）
 * - Phase 4.C+ 真实 scheduler 接入后读 store.list() 消费
 *
 * 严格不副作用：
 * - 不写 infoStore
 * - 不发飞书
 * - 不调 LLM
 */
export function createDeferHandler(ctx: DeferActionContext = {}): ActionHandler {
  const store = ctx.store ?? createDeferredActionStore()
  return {
    name: 'defer',
    action: 'defer',
    async execute(decision: ActionExecution): Promise<ActionResult> {
      try {
        const pendingId = store.enqueue(decision)
        return okResult(decision, { pendingId })
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err)
        ctx.logger?.warn('[action:defer] 入队失败: %s', detail)
        return failResult(decision, `defer failed: ${detail}`)
      }
    },
  }
}

/**
 * NotifyStubActionContext —— notify stub handler 需要的依赖（Phase 4.B 保留的 fallback）
 *
 * 注：真实 notify handler 由 createNotifyHandler 实现（Phase 4.C），
 * createNotifyStubHandler 仅作为 fallback：
 * - 当 plugin 检测到 feishu 或 eventBus 缺失时，notify stub 保留
 * - 当外部不调用 createActionHandlerRegistry.register 覆盖时，stub 仍生效
 */
export interface NotifyStubActionContext {
  logger?: { warn(msg: string, ...args: unknown[]): void }
}

/**
 * notifyStubHandler —— notify action 的默认 stub handler
 *
 * 行为：
 * - 始终 success=false
 * - error = "notification handler not configured"
 *
 * 安全语义：
 * - 不调用 FeishuClient
 * - 不调用任何外部通知 SDK
 * - 真实 notify handler 必须由 Phase 4.C+ 显式注册并配置 FeishuClient 依赖
 *
 * 设计动机（用户决策，2026-08-27）：
 * "如果现有项目没有成熟 notification service：不要自己重新实现 Feishu API。
 *  可以先提供一个明确的 notify handler stub：success = false + error = 'notification handler not configured'。
 *  不要伪造成功。"
 */
export function createNotifyStubHandler(ctx: NotifyStubActionContext = {}): ActionHandler {
  return {
    name: 'notify-stub',
    action: 'notify',
    async execute(decision: ActionExecution): Promise<ActionResult> {
      ctx.logger?.warn(
        '[action:notify] notify handler not configured（Phase 4.B stub）。decisionId=%s ruleId=%s',
        decision.decisionId, decision.ruleId,
      )
      return failResult(decision, 'notification handler not configured')
    },
  }
}

/**
 * ActActionContext —— act handler 需要的依赖（Phase 4.B 第一版仅 stub）
 *
 * 严格安全约束（用户决策，2026-08-27）：
 * - act handler **禁止执行任意 shell / 任意 JS / 任意插件调用**
 * - 未配置 handler 时 success=false
 * - **绝对不要默认执行任意 command**
 *
 * 后续 act 真实实现必须经过：
 * 1. 显式注册 ActionHandler（不允许内部 fallback 调 InfoAgent / Plugin）
 * 2. ActionHandler 内部必须实现 D-AGENT-06 最小权限注入
 * 3. 调用任何 shell 都需经过白名单校验（属 Phase 4.C+）
 */
export interface ActActionContext {
  logger?: { warn(msg: string, ...args: unknown[]): void }
}

/** Explicitly registered side-effect capability for the real act handler. */
export interface ActCapability {
  name: string
  execute(payload: unknown): Promise<unknown> | unknown
}

export interface RealActActionContext {
  capabilities: readonly ActCapability[]
  maxPayloadBytes?: number
  logger?: { warn(msg: string, ...args: unknown[]): void }
}

function actionPlan(decision: ActionExecution): ActionPlan {
  if (decision.plan) return decision.plan
  if (decision.arguments && Object.keys(decision.arguments).some(key => key === 'channel' || key === 'target' || key === 'urgency' || key === 'payload')) return decision.arguments as ActionPlan
  if (!decision.reason.trim().startsWith('{')) return {}
  try {
    const value = JSON.parse(decision.reason) as Record<string, unknown>
    return (value.plan && typeof value.plan === 'object' ? value.plan : value) as ActionPlan
  } catch { return {} }
}

/** Real act handler: only invokes explicitly registered capabilities. */
export function createActHandler(ctx: RealActActionContext): ActionHandler {
  const capabilities = new Map(ctx.capabilities.map((entry) => [entry.name, entry]))
  const maxPayloadBytes = ctx.maxPayloadBytes ?? 32 * 1024
  return {
    name: 'act-allowlist',
    action: 'act',
    async execute(decision: ActionExecution): Promise<ActionResult> {
      const plan = actionPlan(decision)
      const payload = plan.payload
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return failResult(decision, 'act payload must be an object')
      const input = payload as Record<string, unknown>
      const operation = typeof input.operation === 'string' ? input.operation : typeof input.action === 'string' ? input.action : undefined
      const capability = operation ? capabilities.get(operation) : undefined
      if (!capability) return failResult(decision, `act operation not allowlisted: ${operation ?? '(missing)'}`)
      const args = input.args ?? input.payload ?? {}
      if (JSON.stringify(args).length > maxPayloadBytes) return failResult(decision, 'act payload exceeds size limit')
      try {
        const result = await capability.execute(args)
        return { ...okResult(decision), data: { kind: 'act', values: { operation, result } }, metadata: { operation } }
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err)
        ctx.logger?.warn('[action:act] capability=%s failed: %s', operation, detail)
        return failResult(decision, `act capability failed: ${detail}`)
      }
    },
  }
}

/**
 * actStubHandler —— act action 的默认 stub handler
 *
 * 行为：
 * - 始终 success=false
 * - error = "action handler not configured"
 *
 * 这是最重要的安全边界。
 *
 * 设计动机（用户决策，2026-08-27）：
 * "act 必须经过显式注册的 ActionHandler。"
 * "不要为了测试而加入 fake shell executor。"
 */
export function createActStubHandler(ctx: ActActionContext = {}): ActionHandler {
  return {
    name: 'act-stub',
    action: 'act',
    async execute(decision: ActionExecution): Promise<ActionResult> {
      ctx.logger?.warn(
        '[action:act] act handler not configured（Phase 4.B 安全 stub；禁止任意 shell）。decisionId=%s ruleId=%s',
        decision.decisionId, decision.ruleId,
      )
      return failResult(decision, 'action handler not configured')
    },
  }
}

// ── 真实 NotifyHandler（Phase 4.C：Carapace 第一个真实 Action）────────────

/**
 * NotifyFeishuLike —— NotifyHandler 依赖的 Feishu 最小接口
 *
 * 结构化类型（structural typing）：仅声明 sendToChat；不强制注入完整 FeishuClient。
 * 这样 NotifyHandler 不依赖完整 FeishuClient，便于测试用 mock 替代。
 *
 * FeishuClient.sendToChat 已存在（services/feishu.ts:49）；结构兼容。
 */
export interface NotifyFeishuLike {
  sendToChat(chatId: string, text: string): Promise<void>
}

/**
 * NotifyEventBusLike —— NotifyHandler 依赖的 EventBus 最小接口
 *
 * 结构化类型：仅声明 get（按 eventId 反查 CarapaceEvent）。
 * EventBus.get(id) 已存在（services/eventBus.ts:140，Phase 4.C 最小增量）。
 */
export interface NotifyEventBusLike {
  get(id: string): CarapaceEvent | undefined
}

/**
 * NotifyActionContext —— NotifyHandler 依赖上下文
 *
 * 关键约束：
 * - feishu + eventBus 是必须依赖（dryRun=true 时 feishu 仍需注入但不被调用）
 * - dryRun 复用现有 CarapaceConfig.dryRun（CARAPACE_DRY_RUN=1）
 * - logger 可选；用于 dryRun 日志 + 成功/失败日志
 *
 * NotifyHandler 是 Feishu-aware 的；Decision / Attention / DecisionEngine 不感知 Feishu。
 */
export interface NotifyActionContext {
  feishu: NotifyFeishuLike
  eventBus: NotifyEventBusLike
  dryRun: boolean
  bark?: { send(target: string, text: string): Promise<void> }
  email?: { send(target: string, text: string): Promise<void> }
  urgency2Enabled?: boolean
  logger?: {
    info(msg: string, ...args: unknown[]): void
    warn(msg: string, ...args: unknown[]): void
  }
}

/**
 * FeishuEventData —— Feishu event.data 的最小视图
 *
 * 由 feishu-adapter.ts 翻译 FeishuMessageEvent / FeishuImageEvent 时写入 CarapaceEvent.data。
 * 最小契约：
 * - chatId 必需（用于 sendToChat）
 * - text 可选（仅 message 类型事件有；image 类型无；用于上下文回显）
 *
 * 不读其他字段（openId / messageId / meta 等）；Phase 4.C 第一版不需要。
 *
 * extends Record<string, unknown> 是为了让 isFeishuEventData 的 type predicate
 * 能通过 TS 的"参数类型与谓词类型必须可赋值"约束。
 */
interface FeishuEventData extends Record<string, unknown> {
  /** 飞书 chat id（p2p / 群聊均可；sendToChat 走 receive_id_type=chat_id） */
  chatId: string
  /** 原始文本（仅 message 类型事件有；image 类型无） */
  text?: string
}

/**
 * 类型守卫：CarapaceEvent.data 形如 FeishuEventData
 *
 * 不使用 any；只校验 chatId 字段（必须为非空 string）。
 * 校验通过后 TypeScript 视 data 为 FeishuEventData，可安全访问 chatId。
 */
function isFeishuEventData(d: Record<string, unknown>): d is FeishuEventData {
  return typeof d.chatId === 'string' && (d.chatId as string).length > 0
}

/**
 * createNotifyHandler —— notify action 的真实 handler（Phase 4.C）
 *
 * 行为（顺序判断，任一失败立即返回 success=false）：
 * 1. decision.eventId undefined  → "no source event for state-only trigger"
 *    （state-only 触发如 carapace/state_changed 没有源事件）
 * 2. eventBus.get(eventId) === undefined  → "event evicted from window"
 *    （事件已被 sliding window 丢弃；windowSize 默认 200）
 * 3. event.source !== 'feishu'  → "unsupported source for notify: ${source}"
 *    （当前仅支持 feishu；其他 source 留作 Phase 4.D+ 扩展）
 * 4. !isFeishuEventData(event.data)  → "feishu event missing chat context"
 *    （Feishu 事件但 data.chatId 缺失 / 非字符串 / 空字符串）
 * 5. dryRun=true  → 仅日志，return success=true + metadata={dryRun,chatId,textPreview}
 * 6. dryRun=false → feishu.sendToChat(chatId, text)；
 *    成功 → success=true + metadata={chatId}；失败 → success=false + error
 *
 * 消息文本（第一版最小化；不引入模板系统 / 卡片 DSL / i18n / LLM 生成）：
 *   [Carapace] ${priority}
 *   ${reason}
 *
 *   源消息: ${originalText.slice(0, 200)}    // 仅当 text 存在
 *
 * 严格安全 / 不允许：
 * - ❌ 任何 shell / exec / plugin 调用（NotifyHandler 不持有 shell 接口）
 * - ❌ 自动 fallback（source 非 feishu 即失败，不尝试其他通道）
 * - ❌ 伪造 success（任何错误都明确返回 success=false + error）
 * - ❌ 修改 Decision / AttentionItem / WorldState
 * - ❌ LLM 生成消息内容
 */
export function createNotifyHandler(ctx: NotifyActionContext): ActionHandler {
  return {
    name: 'notify',
    action: 'notify',
    llmDescription: '通过已接入的通知通道发送内容。只在用户明确要求外部通知时使用。参数包括 channel、target、urgency；通知文本由 Runtime 从来源事件生成。',
    parameters: { type: 'object', properties: { channel: { type: 'string', enum: ['feishu', 'bark', 'email'] }, target: { type: 'string' }, urgency: { type: 'integer', enum: [0, 1, 2] } }, additionalProperties: false },
    async execute(decision: ActionExecution): Promise<ActionResult> {
      const plan = actionPlan(decision)
      if (plan.urgency === 2 && !ctx.urgency2Enabled) return failResult(decision, 'urgency=2 notification is disabled')
      const channel = plan.channel ?? 'feishu'
      if (!decision.eventId && channel === 'feishu') return failResult(decision, 'no source event for Feishu notification')
      const event = decision.eventId ? ctx.eventBus.get(decision.eventId) : undefined
      if (decision.eventId && !event) return failResult(decision, 'event evicted from window')
      if (channel === 'feishu') {
        if (!event || event.source !== 'feishu') return failResult(decision, `unsupported source for notify: ${event?.source ?? 'none'}`)
        if (!isFeishuEventData(event.data)) return failResult(decision, 'feishu event missing chat context')
      } else if (event && event.source !== channel && event.source !== 'feishu') {
        return failResult(decision, `unsupported source for notify: ${event.source}`)
      }

      const chatId = event && typeof event.data.chatId === 'string' ? event.data.chatId : ''
      const originalText = event && typeof event.data.text === 'string' ? event.data.text : ''

      // 5. 构造通知文本（第一版最小化）
      const lines: string[] = [`[Carapace] ${decision.priority}`, decision.reason]
      if (originalText) lines.push('', `源消息: ${originalText.slice(0, 200)}`)
      const text = lines.join('\n')

      const target = plan.target ?? chatId
      if (!target) return failResult(decision, `notify target missing for ${channel}`)

      if (channel !== 'feishu') {
        if (ctx.dryRun) return okResult(decision, { dryRun: true, channel, target, textPreview: text.slice(0, 80) })
        try {
          if (channel === 'bark' && ctx.bark) await ctx.bark.send(target, text)
          else if (channel === 'email' && ctx.email) await ctx.email.send(target, text)
          else return failResult(decision, `notification channel not configured: ${channel}`)
          return okResult(decision, { channel, target })
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err)
          return failResult(decision, `${channel} notification failed: ${detail}`)
        }
      }

      // 6. dryRun 拦截：仅记录日志，不发送
      if (ctx.dryRun) {
        ctx.logger?.info(
          '[action:notify] dryRun=true 不发送。chatId=%s decisionId=%s text=%s',
          chatId, decision.decisionId, text.slice(0, 80),
        )
        return okResult(decision, {
          dryRun: true,
          chatId: target,
          textPreview: text.slice(0, 80),
        })
      }

      // 7. 真实发送
      try {
        await ctx.feishu.sendToChat(target, text)
        ctx.logger?.info(
          '[action:notify] 发送成功。chatId=%s decisionId=%s',
          target, decision.decisionId,
        )
        return okResult(decision, { chatId: target })
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err)
        ctx.logger?.warn(
          '[action:notify] sendToChat 失败 (decisionId=%s chatId=%s): %s',
          decision.decisionId, chatId, detail,
        )
        return failResult(decision, `feishu sendToChat failed: ${detail}`)
      }
    },
  }
}

// ── ActionExecutor 服务工厂 ─────────────────────────────────────────────

/**
 * ActionExecutorOptions —— Executor 创建参数
 *
 * 设计原则：
 * - registry / deferredStore 可由外部注入（测试用；默认使用内置实例）
 * - 外部可注册额外 handler（fire-and-forget）
 */
export interface ActionExecutorOptions {
  registry?: ActionHandlerRegistry
  deferredStore?: DeferredActionStore
  confirm?: (input: import('../types/action.js').ActionExecution, handler: import('../types/action.js').ActionHandler) => Promise<ActionResult>
}

// ── Memory handlers（Phase 5.2）────────────────────────────────────────────

/**
 * MemoryRememberContext —— memory.remember handler 需要的最小依赖
 */
export interface MemoryRememberContext {
  memory: import('../types/memory.js').MemoryStore
  logger?: { warn(msg: string, ...args: unknown[]): void }
}

/**
 * MemoryForgetContext —— memory.forget handler 需要的最小依赖
 */
export interface MemoryForgetContext {
  memory: import('../types/memory.js').MemoryStore
  logger?: { warn(msg: string, ...args: unknown[]): void }
}

/**
 * memory.remember handler（Phase 5.2）
 *
 * 行为：
 * - 从 Decision.reason 中解析 JSON { subject, type, value, confidence? }
 * - 调用 MemoryStore.upsertFact，source='user-explicit'，createdBy='user-explicit'
 * - 同 type+subject 已存在时原地更新（Phase 5.0 upsert 语义）
 *
 * 约束：
 * - 不经过 Reflection（source='user-explicit' 直接写入 active）
 * - 不调用 createForgetMarker（那是 forget 的职责）
 * - 写失败 → success=false（不抛异常给 caller）
 * - Decision.reason 不是合法 JSON 时：尝试用 reason 本身作为 value，subject 尝试解析
 */
export function createMemoryRememberHandler(ctx: MemoryRememberContext): ActionHandler {
  return {
    name: 'memory.remember',
    action: 'memory.remember',
    parameters: { type: 'object', properties: { subject: { type: 'string' }, type: { type: 'string' }, value: { type: 'string' }, confidence: { type: 'number' } }, required: ['subject', 'value'], additionalProperties: false },
    async execute(decision: ActionExecution): Promise<ActionResult> {
      try {
        const parsed = tryParseRememberReason(decision.reason)
        if (!parsed) {
          return failResult(decision, `memory.remember: cannot parse reason: ${decision.reason}`)
        }

        const { subject, type, value, confidence } = parsed

        const fact: import('../types/memory.js').LongMemoryFact = {
          id: '', // upsert 时自动生成或保持已有 id
          type: type ?? 'fact',
          subject: subject ?? decision.reason.slice(0, 100),
          value: value ?? decision.reason,
          confidence: confidence ?? 0.9,
          source: 'user-explicit',
          state: 'active',
          representativeEvidenceIds: [],
          evidenceCount: 1,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          createdBy: 'user-explicit',
          privacyLevel: 'L1',
        }

        const saved = await ctx.memory.upsertFact(fact)
        return {
          success: true,
          action: 'memory.remember',
          decisionId: decision.decisionId,
          executedAt: Date.now(),
          metadata: {
            factId: saved.id,
            subject: saved.subject,
            type: saved.type,
          },
        }
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err)
        ctx.logger?.warn('[action:memory.remember] 写入失败: %s', detail)
        return failResult(decision, `memory.remember failed: ${detail}`)
      }
    },
  }
}

/**
 * memory.forget handler（Phase 5.2）
 *
 * 行为：
 * - 从 Decision.reason 中解析 JSON { subject?, type?, id? } 作为查询条件
 * - 调用 MemoryStore.forgetByQuery（原子操作，内部包含 createForgetMarker + fact purge + audit）
 * - 返回被删除的事实数量
 *
 * 约束：
 * - 不直接调用 createForgetMarker（由 forgetByQuery 内部处理）
 * - 不自己写 audit（MemoryStore.forgetByQuery 内部处理）
 * - MemoryStore.forgetByQuery 是幂等的（找不到 = 0，不报错）
 * - 返回 forgottenCount === 0 时仍为 success=true（"已经没有了"也是成功）
 */
export function createMemoryForgetHandler(ctx: MemoryForgetContext): ActionHandler {
  return {
    name: 'memory.forget',
    action: 'memory.forget',
    parameters: { type: 'object', properties: { subject: { type: 'string' }, type: { type: 'string' }, subjectPrefix: { type: 'string' } }, additionalProperties: false },
    async execute(decision: ActionExecution): Promise<ActionResult> {
      try {
        const query = tryParseForgetQuery(decision.reason)
        if (!query) {
          return failResult(decision, `memory.forget: cannot parse reason: ${decision.reason}`)
        }

        const forgottenCount = await ctx.memory.forgetByQuery(query)
        return {
          success: true,
          action: 'memory.forget',
          decisionId: decision.decisionId,
          executedAt: Date.now(),
          metadata: {
            forgottenCount,
            query,
          },
        }
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err)
        ctx.logger?.warn('[action:memory.forget] 执行失败: %s', detail)
        return failResult(decision, `memory.forget failed: ${detail}`)
      }
    },
  }
}

// ── filesystem.read handler（Phase D：第一批真实 Capability）──────────────

/**
 * FilesystemReadContext —— filesystem.read handler 需要的最小依赖
 */
export interface FilesystemReadContext {
  /** 允许读取的根目录（路径必须为绝对路径） */
  allowedRoot: string
  /** Logger */
  logger?: {
    info(msg: string, ...args: unknown[]): void
    warn(msg: string, ...args: unknown[]): void
  }
}


// ── system.info handler（Phase E：只读系统环境信息）──────────────────────
export interface SystemInfoContext {
  diskPath: string
  logger?: { info(msg: string, ...args: unknown[]): void; warn(msg: string, ...args: unknown[]): void }
}
type SystemInfoScope = 'cpu' | 'memory' | 'disk' | 'process' | 'environment'

/** 只读系统快照：不执行 shell、不写 WorldState。 */
export function createSystemInfoHandler(ctx: SystemInfoContext): ActionHandler {
  return {
    name: 'system.info', action: 'system.info',
    async execute(decision: ActionExecution): Promise<ActionResult> {
      const scopes = parseSystemInfoScopes(decision.reason)
      if (!scopes) return failResult(decision, `system.info: cannot parse reason: ${decision.reason}`)
      try {
        const info: Record<string, unknown> = {}
        if (scopes.includes('cpu')) { const list = cpus(); info.cpu = { count: list.length, model: list[0]?.model ?? 'unknown', loadAverage: loadavg() } }
        if (scopes.includes('memory')) { const total = totalmem(); const free = freemem(); info.memory = { totalBytes: total, freeBytes: free, usedBytes: total - free, usageRatio: total > 0 ? (total - free) / total : 0 } }
        if (scopes.includes('disk')) {
          try { const fs = await statfs(ctx.diskPath); const b = Number(fs.bsize); const total = Number(fs.blocks) * b; info.disk = { path: ctx.diskPath, totalBytes: total, availableBytes: Number(fs.bavail) * b, usedBytes: Math.max(0, total - Number(fs.bfree) * b) } }
          catch (err) { info.disk = { path: ctx.diskPath, error: err instanceof Error ? err.message : String(err) } }
        }
        if (scopes.includes('process')) { const u = process.memoryUsage(); info.process = { pid: process.pid, uptimeSeconds: process.uptime(), runtimeUptimeSeconds: uptime(), rssBytes: u.rss, heapUsedBytes: u.heapUsed, heapTotalBytes: u.heapTotal } }
        if (scopes.includes('environment')) { const env = process.env; info.environment = { hostname: hostname(), platform: platform(), arch: arch(), nodeVersion: process.version, user: userInfo().username, cwd: process.cwd(), runtime: env.CARAPACE_RUNTIME_ENABLED === '1', llmBackend: env.CARAPACE_LLM_BACKEND ?? 'dashscope', dryRun: env.CARAPACE_DRY_RUN === '1' } }
        ctx.logger?.info('[action:system.info] 读取系统信息成功 scopes=%s', scopes.join(','))
        return okResult(decision, { info, scopes })
      } catch (err) { const detail = err instanceof Error ? err.message : String(err); ctx.logger?.warn('[action:system.info] 读取失败: %s', detail); return failResult(decision, `system.info failed: ${detail}`) }
    },
  }
}

function parseSystemInfoScopes(reason: string): SystemInfoScope[] | null {
  const all: SystemInfoScope[] = ['cpu', 'memory', 'disk', 'process', 'environment']
  if (!reason.trim()) return all
  try { const parsed: unknown = JSON.parse(reason); if (parsed === null || typeof parsed !== 'object') return null; const raw = (parsed as { scope?: unknown }).scope; if (raw === undefined) return all; if (!Array.isArray(raw) || !raw.every((v) => typeof v === 'string' && all.includes(v as SystemInfoScope))) return null; return raw as SystemInfoScope[] } catch { return null }
}
interface FilesystemReadParams {
  path: string
  encoding?: string
}

/**
 * filesystem.read handler
 *
 * 行为：
 * - 从 Decision.reason 中解析 JSON { path, encoding? }
 * - 安全校验：规范化路径后验证仍在 allowedRoot 内
 * - 读取文件内容（encoding 默认为 utf-8）
 * - 返回 content + metadata
 *
 * 约束：
 * - 不读取 allowedRoot 以外的任何路径
 * - 不执行文件（仅读取）
 * - encoding 非法时返回 success=false
 * - 文件不存在 / 无权限 → success=false + 明确 error
 * - 目录而非文件 → success=false + 明确 error
 */
export function createFilesystemReadHandler(ctx: FilesystemReadContext): ActionHandler {
  return {
    name: 'filesystem.read',
    action: 'filesystem.read',
    llmDescription: '读取配置允许的工作区文件。参数 schema：{"path": string, "encoding"?: "utf8"|"base64"}。path 必须位于当前配置的读取根目录内；结果包含 content、size 和 sha256，后续 filesystem.edit 需要使用该 sha256。',
    async execute(input: import('../types/action.js').ActionExecution): Promise<ActionResult> {
      const decision = input
      // 1. 解析 reason JSON
      const params = tryParseReadParams(decision.reason)
      if (!params) {
        return failResult(decision, `filesystem.read: cannot parse reason: ${decision.reason}`)
      }

      if (!params.path) {
        return failResult(decision, 'filesystem.read: path is required')
      }

      // 2. 安全校验：规范化路径，验证在 allowedRoot 内
      const normalizedPath = isAbsolute(params.path)
        ? params.path
        : resolve(ctx.allowedRoot, params.path)

      // 检查规范化后的路径是否在 allowedRoot 下
      // 使用 resolve 将 allowedRoot 也规范化，防止 /foo//bar vs /foo/ 的问题
      const normalizedRoot = resolve(ctx.allowedRoot)
      if (!normalizedPath.startsWith(normalizedRoot)) {
        ctx.logger?.warn(
          '[action:filesystem.read] 路径越界: path=%s allowedRoot=%s',
          normalizedPath, normalizedRoot,
        )
        return failResult(decision, `filesystem.read: path outside allowed root: ${params.path}`)
      }

      // 3. 校验 encoding
      const encoding = params.encoding ?? 'utf-8'
      const validEncodings = ['utf-8', 'utf8', 'ascii', 'base64', 'hex']
      if (!validEncodings.includes(encoding.toLowerCase())) {
        return failResult(decision, `filesystem.read: unsupported encoding: ${encoding}`)
      }

      // 4. 读取文件
      try {
        const content = await readFile(normalizedPath, { encoding: encoding as BufferEncoding })
        ctx.logger?.info(
          '[action:filesystem.read] 读取成功: path=%s encoding=%s size=%d',
          normalizedPath, encoding, String(content).length,
        )
        return okResult(decision, {
          path: normalizedPath,
          encoding,
          content,
          size: Buffer.byteLength(String(content), encoding as BufferEncoding),
          sha256: createHash('sha256').update(Buffer.from(String(content), encoding as BufferEncoding)).digest('hex'),
        })
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err)
        ctx.logger?.warn('[action:filesystem.read] 读取失败: path=%s error=%s', normalizedPath, detail)
        return failResult(decision, `filesystem.read failed: ${detail}`)
      }
    },
  }
}

export interface DocumentReadContext extends FilesystemReadContext {
  maxBytes?: number
  maxTextChars?: number
}

export interface QQFileDownloadContext {
  downloadRoot: string
  maxBytes?: number
  authorize?: (sourceEventId: string | undefined, sessionId: string | undefined, url: string) => boolean
  logger?: { info(msg: string, ...args: unknown[]): void; warn(msg: string, ...args: unknown[]): void }
}

/** Download a QQ attachment only when explicitly enabled and allowlisted. */
export function createQQFileDownloadHandler(ctx: QQFileDownloadContext): ActionHandler {
  return {
    name: 'qq.file.download',
    action: 'qq.file.download',
    llmDescription: '仅处理绑定 QQ 用户在当前消息中发送“下载这个文件”或“保存这个附件”等简短明确指令，且仅有一个文件附件的情况。参数：{"url": string, "fileName"?: string}。只接受允许的 QQ 文件域名。',
    async execute(decision: ActionExecution): Promise<ActionResult> {
      let params: unknown = decision.arguments
      if (Object.keys(decision.arguments).length === 0) {
        try { params = JSON.parse(decision.reason) } catch { return failResult(decision, 'qq.file.download: invalid arguments') }
      }
      if (!params || typeof params !== 'object' || Array.isArray(params)) return failResult(decision, 'qq.file.download: invalid arguments')
      const { url: ref, fileName } = params as Record<string, unknown>
      if (typeof ref !== 'string' || !ref || ref.length > 4096 || (fileName !== undefined && typeof fileName !== 'string')) return failResult(decision, 'qq.file.download: invalid arguments')
      let url: URL
      try { url = new URL(ref) } catch { return failResult(decision, 'qq.file.download: invalid URL') }
      if (url.protocol !== 'https:' || url.port || url.username || url.password || !['multimedia.nt.qq.com', 'gchat.qpic.cn', 'c2cpicdw.qpic.cn', 'gchat.qlogo.cn'].includes(url.hostname)) return failResult(decision, 'qq.file.download: host not allowed')
      if (!ctx.authorize?.(decision.sourceEventId ?? decision.eventId, decision.channelSessionId, ref)) return failResult(decision, 'qq.file.download: explicit request and matching attachment required')
      let response: Response
      try { response = await fetch(url, { signal: AbortSignal.timeout(30_000), redirect: 'error' }) }
      catch (err) { return failResult(decision, `qq.file.download failed: ${err instanceof Error ? err.message : String(err)}`) }
      if (!response.ok) return failResult(decision, `qq.file.download failed: HTTP ${response.status}`)
      const contentLength = Number(response.headers.get('content-length') ?? 0)
      const maxBytes = Number.isSafeInteger(ctx.maxBytes) && ctx.maxBytes! > 0 ? Math.min(ctx.maxBytes!, 32 * 1024 * 1024) : 32 * 1024 * 1024
      if (contentLength > maxBytes) return failResult(decision, 'qq.file.download: file exceeds size limit')
      if (!response.body) return failResult(decision, 'qq.file.download: empty response')
      const reader = response.body.getReader()
      const chunks: Uint8Array[] = []
      let total = 0
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          total += value.byteLength
          if (total > maxBytes) { await reader.cancel(); return failResult(decision, 'qq.file.download: file exceeds size limit') }
          chunks.push(value)
        }
      } catch { return failResult(decision, 'qq.file.download: response interrupted') }
      const buffer = Buffer.concat(chunks, total)
      const rawName = fileName?.trim() || basename(url.pathname)
      const sanitized = basename(rawName.replace(/\\/g, '/')).replace(/[^\w.\-\u4e00-\u9fff ]/gu, '_').slice(0, 160).replace(/[. ]+$/u, '')
      const safeName = !sanitized || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9]) *(?:\.|$)/iu.test(sanitized) ? `qq-file-${randomUUID()}` : sanitized
      await mkdir(ctx.downloadRoot, { recursive: true })
      let finalPath = resolve(ctx.downloadRoot, safeName)
      try { await writeFile(finalPath, buffer, { flag: 'wx' }) }
      catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
        finalPath = resolve(ctx.downloadRoot, `${randomUUID()}-${safeName}`)
        await writeFile(finalPath, buffer, { flag: 'wx' })
      }
      ctx.logger?.info('[action:qq.file.download] 下载完成 path=%s bytes=%d ext=%s', finalPath, buffer.length, extname(finalPath))
      return okResult(decision, { path: finalPath, fileName: basename(finalPath), bytes: buffer.length, sha256: createHash('sha256').update(buffer).digest('hex') })
    },
  }
}

/** Read PDF/DOCX text from the configured local root. */
export function createDocumentReadHandler(ctx: DocumentReadContext): ActionHandler {
  return {
    name: 'document.read',
    action: 'document.read',
    llmDescription: '读取允许目录中的本地 PDF 或 DOCX 文本。参数 schema：{"path": string}。只读，不执行文件；路径必须位于配置的读取根目录内。扫描版 PDF 和旧版 .doc 需要先转换或 OCR。',
    async execute(decision: ActionExecution): Promise<ActionResult> {
      let params: { path?: string }
      try { params = JSON.parse(decision.reason) as { path?: string } } catch { return failResult(decision, 'document.read: reason 必须是 JSON') }
      if (!params.path) return failResult(decision, 'document.read: path is required')
      const normalizedPath = isAbsolute(params.path) ? params.path : resolve(ctx.allowedRoot, params.path)
      const normalizedRoot = resolve(ctx.allowedRoot)
      if (normalizedPath !== normalizedRoot && !normalizedPath.startsWith(normalizedRoot + '\\') && !normalizedPath.startsWith(`${normalizedRoot}/`)) {
        return failResult(decision, 'document.read: path outside allowed root')
      }
      try {
        const result = await readLocalDocument(normalizedPath, { maxBytes: ctx.maxBytes, maxTextChars: ctx.maxTextChars })
        ctx.logger?.info('[action:document.read] 读取成功 path=%s format=%s bytes=%d', normalizedPath, result.format, result.bytes)
        return okResult(decision, { ...result })
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err)
        ctx.logger?.warn('[action:document.read] 读取失败 path=%s error=%s', normalizedPath, detail)
        return failResult(decision, `document.read failed: ${detail}`)
      }
    },
  }
}

/**
 * 解析 Decision.reason 中的 filesystem.read 参数。
 * 期望 JSON: { path, encoding? }
 */
function tryParseReadParams(reason: string): FilesystemReadParams | null {
  try {
    const parsed = JSON.parse(reason)
    if (typeof parsed === 'object' && parsed !== null) {
      return {
        path: parsed.path !== undefined ? String(parsed.path) : '',
        encoding: parsed.encoding !== undefined ? String(parsed.encoding) : undefined,
      }
    }
  } catch {
    // 不是 JSON
  }
  return null
}

// ── JSON reason 解析辅助 ───────────────────────────────────────────────

interface RememberParse {
  subject?: string
  type?: import('../types/memory.js').FactType
  value?: string
  confidence?: number
}

interface ForgetQueryParse {
  subject?: string
  type?: import('../types/memory.js').FactType
  subjectPrefix?: string
}

/**
 * 解析 Decision.reason 中的 remember 参数。
 * 期望 JSON: { subject, type?, value?, confidence? }
 * 如果 reason 本身不是 JSON，尝试提取。
 */
function tryParseRememberReason(reason: string): RememberParse | null {
  try {
    const parsed = JSON.parse(reason)
    if (typeof parsed === 'object' && parsed !== null) {
      return {
        subject: String(parsed.subject ?? ''),
        type: parsed.type,
        value: parsed.value !== undefined ? String(parsed.value) : undefined,
        confidence: parsed.confidence !== undefined ? Number(parsed.confidence) : undefined,
      }
    }
  } catch {
    // 不是 JSON，尝试提取
  }
  // 兜底：如果 reason 包含 key=value 模式
  const match = reason.match(/"subject"\s*:\s*"([^"]+)"/)
  if (match) {
    return { subject: match[1] }
  }
  return null
}

/**
 * 解析 Decision.reason 中的 forget 查询参数。
 * 期望 JSON: { subject?, type?, subjectPrefix? }
 */
function tryParseForgetQuery(reason: string): ForgetQueryParse | null {
  try {
    const parsed = JSON.parse(reason)
    if (typeof parsed === 'object' && parsed !== null) {
      return {
        subject: parsed.subject !== undefined ? String(parsed.subject) : undefined,
        type: parsed.type,
        subjectPrefix: parsed.subjectPrefix !== undefined ? String(parsed.subjectPrefix) : undefined,
      }
    }
  } catch {
    // 不是 JSON
  }
  // 兜底：直接用 reason 作为 subject
  return { subject: reason.trim() }
}

/**
 * 工厂函数：创建 ActionExecutor 实例
 *
 * - 默认 registry 已注册 5 个内置 handler（noop/remember(defer-store)/defer/notify-stub/act-stub）
 * - remember handler 需要 RememberActionContext.store；无 ctx 时默认 success=false + error
 * - defer / notify-stub / act-stub 可独立构造
 *
 * 注意：Phase 4.B 第一版默认**不提供** remember handler（需要 ctx 注入 store）。
 * 调用方可在外层手动 register(createRememberHandler({ store })) 注入。
 */
export function createActionExecutor(opts: ActionExecutorOptions = {}): ActionExecutorService {
  const registry = opts.registry ?? createActionHandlerRegistry()
  const deferredStore = opts.deferredStore ?? createDeferredActionStore()

  // 默认注册安全 handler：
  // - noop / defer / notify-stub / act-stub 不依赖外部 ctx，进来即可用
  // - remember handler 需要 store 依赖，由调用方显式 register（如 plugin 装配时）
  registry.register(noopHandler)
  registry.register(createDeferHandler({ store: deferredStore }))
  registry.register(createNotifyStubHandler())
  registry.register(createActStubHandler())

  return {
    registry,
    deferredStore,

    async executeAction(input: import('../types/action.js').ActionExecution): Promise<ActionResult> {
      const handler = registry.get(input.action)
      if (!handler) return failResult(input, `no handler registered for action: ${input.action}`)
      try {
        const result = handler.requiresConfirmation
          ? opts.confirm ? await opts.confirm(input, handler) : failResult(input, 'confirmation unavailable')
          : await handler.execute(input)
        return {
          ...result,
          intentionIds: input.intentionIds,
          conversationId: result.conversationId ?? input.conversationId,
          channelSessionId: result.channelSessionId ?? input.channelSessionId,
          taskId: result.taskId ?? input.taskId,
          cognitionId: result.cognitionId ?? input.cognitionId,
          actionExecutionId: result.actionExecutionId ?? input.actionExecutionId,
          requestId: result.requestId ?? input.requestId,
          generation: result.generation ?? input.generation,
          sourceEventId: result.sourceEventId ?? input.sourceEventId ?? input.eventId,
          decisionId: result.decisionId ?? input.decisionId,
          action: result.action ?? input.action,
        }
      } catch (err) { return failResult(input, `handler ${handler.name} threw: ${err instanceof Error ? err.message : String(err)}`) }
    },
  }
}
