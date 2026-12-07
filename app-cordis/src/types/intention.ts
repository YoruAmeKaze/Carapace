/**
 * IntentionStore 类型契约
 *
 * Intention 是 Carapace 自主形成的意图：跨请求持久化、可延迟、可由 Scheduler 唤醒。
 *
 * 与现有类型的边界：
 *   CarapaceTask      — 单次 Cognition 会话的任务过程，纯内存，重启不恢复
 *   ShortTermTask — 规则从消息流抽取的文字快照，无法主动触发
 *   Intention     — Carapace 自主意图，JSONL 持久化，Scheduler 可唤醒
 */

/** 意图来源：用户请求产生 / 认知过程主动产生 / 定时规则触发 */
export type IntentionSource = 'user_request' | 'cognition' | 'scheduled_rule'

/**
 * 意图生命周期状态
 *
 *   pending          — 已创建，等待处理窗口
 *   pending_confirm  — 等待用户在 channel 中确认（写操作前置）
 *   active           — 当前 CognitionCore 正在处理
 *   deferred         — 明确延迟，deferUntil 到期后重回 pending
 *   resolved         — 已完成
 *   expired          — 超过 expiresAt 未处理，自动过期
 *   cancelled        — 被用户或系统取消
 */
export type IntentionStatus =
  | 'pending'
  | 'pending_confirm'
  | 'active'
  | 'deferred'
  | 'resolved'
  | 'expired'
  | 'cancelled'

/**
 * 意图优先级，与 AttentionItem.priority 语义对齐
 * urgent > high > normal > low
 */
export type IntentionPriority = 'urgent' | 'high' | 'normal' | 'low'

export interface Intention {
  /** 全局唯一 ID，randomUUID() 生成 */
  intentionId: string

  /** 意图来源 */
  source: IntentionSource

  /**
   * 触发来源的引用 ID，用于追溯
   * user_request → AttentionItem.id 或 messageId
   * cognition    → cognitionId
   * scheduled_rule → ruleId
   */
  triggerId?: string

  /** 优先级 */
  priority: IntentionPriority

  /** 当前状态 */
  status: IntentionStatus

  /**
   * 意图摘要（人类可读，用于 Briefing 和 confirm 请求文本）
   * 例："在明天早上 8 点提醒查邮件"
   */
  summary: string

  /**
   * 意图完成所需的 Action，可选
   * 若存在，Scheduler 唤醒后直接构造 CognitionRequest 携带该 Action 建议
   */
  pendingAction?: {
    action: string
    arguments: Record<string, unknown>
    /** 是否需要用户确认后才执行 */
    requiresConfirmation: boolean
  }

  /**
   * 回复目标通道，用于 Scheduler 唤醒后知道往哪个 IM channel 发消息
   * 格式同 channelSessionId（如 "feishu:oc_xxx" 或 "qq:12345"）
   */
  channelSessionId?: string

  /** 创建时间戳（毫秒） */
  createdAt: number

  /** 最后更新时间戳（毫秒） */
  updatedAt: number

  /**
   * 最晚处理时间（毫秒）
   * 超过此时间仍为 pending/deferred 时自动转为 expired
   * 默认创建后 24 小时
   */
  expiresAt: number

  /**
   * 延迟处理的目标时间（毫秒），仅 status=deferred 时有效
   * Scheduler tick 检查此字段决定是否将 deferred 转回 pending
   */
  deferUntil?: number

  /** 完成时间戳，仅 status=resolved 时有效 */
  resolvedAt?: number

  /** 取消或过期原因，可选 */
  reason?: string
}

// ─── 查询接口 ────────────────────────────────────────────────────────────────

export interface IntentionQuery {
  status?: IntentionStatus | IntentionStatus[]
  source?: IntentionSource
  priority?: IntentionPriority
  channelSessionId?: string
  /** 只返回 expiresAt > now 的意图（排除已过期但未清理的） */
  excludeExpired?: boolean
  limit?: number
}

// ─── 服务接口 ────────────────────────────────────────────────────────────────

export interface IntentionStore {
  /**
   * 创建新意图
   * 自动生成 intentionId、createdAt、updatedAt；
   * expiresAt 默认 createdAt + 24h，可通过 expiresAt 字段覆盖
   */
  create(input: Omit<Intention, 'intentionId' | 'createdAt' | 'updatedAt' | 'expiresAt'> & { expiresAt?: number }): Intention

  /** Claim a live confirmation record after the runtime validates the reply. */
  beginConfirmation(intentionId: string): boolean

  /** Record the terminal outcome of a confirmation. */
  finishConfirmation(intentionId: string, outcome: 'resolved' | 'cancelled', reason: string): Intention | undefined

  /** 按 intentionId 读取 */
  get(intentionId: string): Intention | undefined

  /** 按条件查询，结果按 priority 降序、createdAt 升序排列 */
  query(q: IntentionQuery): Intention[]

  /**
   * 更新意图状态或字段
   * pending_confirm is immutable except for cancellation (status and optional reason).
   * Entering pending_confirm cannot be combined with any other changes.
   */
  update(intentionId: string, patch: Partial<Pick<
    Intention,
    'status' | 'priority' | 'deferUntil' | 'resolvedAt' | 'reason' | 'pendingAction' | 'channelSessionId' | 'summary'
  >>): Intention | undefined

  /**
   * 将 pending/deferred 意图标记为 active
   * 用于 CognitiveScheduler 在发出 carapace/cognition-request 前调用
   */
  activate(intentionId: string): Intention | undefined

  /**
   * 将 active 意图标记为 resolved
   * 用于 CognitionCore cognition/completed 后调用
   */
  resolve(intentionId: string, reason?: string): Intention | undefined

  /**
   * 将意图延迟到指定时间
   * status 变为 deferred，deferUntil 设置
   */
  defer(intentionId: string, deferUntil: number, reason?: string): Intention | undefined

  /**
   * 过期 pending/deferred 意图，取消已过期的 pending_confirm 意图。
   * 返回处理数量
   */
  expireStale(now?: number): number

  /**
   * 扫描 deferred 意图，将 deferUntil <= now 的转回 pending
   * 供 Scheduler tick 调用
   * 返回唤醒数量
   */
  wakeDeferred(now?: number): number

  /** 加载持久化数据（启动时调用） */
  load(): Promise<void>

  /** 持久化全部活跃意图到 JSONL */
  persist(): Promise<void>
}
