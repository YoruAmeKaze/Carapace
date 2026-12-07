/**
 * ScheduledRuleRegistry Plugin —— Cordis integration（Phase 7.1B）
 *
 * 职责：
 * - 创建 ScheduledRuleRegistry 实例
 * - 订阅 EventBus 的 `scheduler:tick` 事件
 * - 每个 tick → registry._evaluate(tick) → predicate → EventBus.publish(businessEvent)
 * - 提供 ctx.scheduledRuleRegistry service
 * - 返回 dispose 钩子（unsubscribe）
 *
 * 设计原则（GPT Review Phase 7.0）：
 * - Registry 是"业务规则层"，不持有 timer（timer 在 SchedulerAdapter）
 * - businessEvent 通过 EventBus.publish() 发射，进入现有流水线：
 *   EventBus → WorldStateUpdater（无 reducer → 忽略）→ AttentionEngine
 * - 不直接调用 AttentionEngine / DecisionEngine / ActionExecutor
 *
 * 第一版（Phase 7.1B）：
 * - 注册一个 deterministic test rule（`test-rule-always-trigger`）
 * - predicate 始终返回 true，每 tick 都触发
 * - 用于验证 `scheduler:tick → rule hit → business event` 闭环
 *
 * 不做（Phase 7.1B 范围外）：
 * - Morning Briefing / Reflection / Reminder 等具体业务规则
 * - LLM-based scheduling
 * - External Services Gateway
 *
 * Cordis quirk 防护：
 * - inject = ['eventBus']
 * - listener try/catch
 * - disposed flag
 *
 * 挂载时序：
 * - ScheduledRuleRegistry 必须在 SchedulerAdapter 之后挂载（依赖 scheduler:tick 事件）
 * - 但 EventBus 是共享的，无需严格顺序（无事件时 evaluate 是空操作）
 */

import type { Context } from '@deepseek-ai/cordis'
import type { CarapaceConfig } from '../config.js'
import type { EventBus } from '../services/eventBus.js'
import { createScheduledRuleRegistry } from '../services/scheduledRuleRegistry.js'
import type { ScheduledRuleRegistryService } from '../services/scheduledRuleRegistry.js'
import type { CarapaceEvent } from '../types/event.js'
import type { ScheduledRule } from '../types/scheduled-rule.js'
import type { IntentionStore } from '../types/intention.js'
import type { AttentionItem } from '../types/attention.js'
import type { ReminderStore } from '../services/reminderStore.js'
import type { FeishuClient } from '../services/feishu.js'
const CONFIRMATION_TIMEOUT_MS = 5 * 60_000

function processIntentions(ctx: Context, bus: EventBus): void {
  const store = (ctx as unknown as { get(name: string): unknown }).get('intentionStore') as IntentionStore | undefined
  if (!store) return

  const now = Date.now()
  store.wakeDeferred(now)
  store.expireStale(now)

  for (const intention of store.query({ status: 'pending_confirm' })) {
    if (intention.updatedAt + CONFIRMATION_TIMEOUT_MS <= now) {
      store.update(intention.intentionId, { status: 'cancelled', reason: 'confirmation timeout' })
    }
  }

  for (const intention of store.query({ status: 'pending', excludeExpired: true })) {
    if (intention.status !== 'pending' || intention.expiresAt <= now) continue
    if (intention.pendingAction?.requiresConfirmation) {
      const waiting = store.update(intention.intentionId, { status: 'pending_confirm' })
      if (waiting?.status === 'pending_confirm') {
        bus.publish({
          source: 'intention', type: 'intention.confirmation.requested',
          sessionId: waiting.channelSessionId,
          data: { intentionId: waiting.intentionId, summary: waiting.summary, channelSessionId: waiting.channelSessionId, pendingAction: waiting.pendingAction },
        })
      }
      continue
    }

    const worldState = ctx.worldState
    if (!worldState || !ctx.get('cognitiveScheduler') || !ctx.get('cognitionCore')) continue
    const snapshot = structuredClone(worldState.getState())
    const active = store.activate(intention.intentionId)
    if (!active || active.status !== 'active') continue
    const item: AttentionItem & { type: string; metadata: Record<string, unknown> } = {
      id: `intention:${active.intentionId}`,
      ruleId: 'intention.wake', type: 'intention.wake', source: 'intention',
      priority: active.priority, action: 'process_intention', reason: active.summary,
      sessionId: active.channelSessionId,
      chatId: active.channelSessionId?.startsWith('feishu:') ? active.channelSessionId.slice('feishu:'.length) : undefined,
      stateSnapshot: snapshot, evaluatedAt: now,
      metadata: { intentionId: active.intentionId, channelSessionId: active.channelSessionId, pendingAction: active.pendingAction },
    }
    ctx.emit('carapace/attention', item)
  }
}
export async function deliverDueReminders(ctx: Context, bus: EventBus): Promise<void> {
  const store = ctx.get('reminderStore') as ReminderStore | undefined
  if (!store) return
  const due = store.claimDue(Date.now())
  for (const reminder of due) {
    try {
      if (reminder.channel === 'feishu') {
        const feishu = ctx.get('feishu') as FeishuClient | undefined
        if (!feishu) throw new Error('Feishu sender unavailable')
        await feishu.sendToChat(reminder.target, `提醒：${reminder.text}`)
        store.markDelivered(reminder.id)
      } else {
        if (!store.enqueueDashboardDelivery(reminder)) throw new Error('Dashboard reminder queue unavailable')
      }
    } catch (error) {
      store.markFailed(reminder.id, error instanceof Error ? error.message : String(error))
      ctx.logger.warn('[scheduled-rule-registry] reminder delivery failed id=%s', reminder.id)
    }
  }
}


/**
 * 默认 test rule（Phase 7.1B 验证用）
 *
 * predicate 始终返回 true，每 tick 都触发 `briefing:due`。
 * 用于验证完整链路：
 *   scheduler:tick → test rule → briefing:due
 */
const TEST_RULE_ALWAYS_TRIGGER: ScheduledRule = {
  ruleId: 'test-rule-always-trigger',
  predicate: () => true,
  businessEvent: {
    source: 'scheduler',
    type: 'briefing:due',
    data: { triggeredBy: 'test-rule-always-trigger' },
    priority: 2,
  },
}

/**
 * ScheduledRuleRegistry Cordis plugin
 */
export function scheduledRuleRegistry(ctx: Context, _config: CarapaceConfig) {
  const bus = ctx.eventBus

  if (!bus) {
    ctx.logger.warn('[scheduled-rule-registry] eventBus 未注入，跳过（Carapace Runtime 未启用？）')
    return
  }

  // 1. 创建 ScheduledRuleRegistry
  const registry: ScheduledRuleRegistryService = createScheduledRuleRegistry(bus, {
    info: ctx.logger.info.bind(ctx.logger),
    warn: ctx.logger.warn.bind(ctx.logger),
  })

  // 2. 注册默认 test rule（Phase 7.1B 验证用）
  registry.register(TEST_RULE_ALWAYS_TRIGGER)

  // 3. 提供 service
  ctx.provide('scheduledRuleRegistry', registry)

  ctx.logger.info(
    '[scheduled-rule-registry] 已启动，%d 规则 registered',
    registry.size(),
  )

  // 4. 订阅 EventBus：每个 scheduler:tick → evaluate
  let disposed = false
  const unsubscribe = bus.subscribe(
    { source: 'scheduler', type: 'scheduler:tick', minPriority: 0 },
    (tick: CarapaceEvent) => {
      if (disposed) return
      try {
        const triggered = registry._evaluate(tick)
        if (triggered > 0) {
          ctx.logger.info(
            '[scheduled-rule-registry] tick#%d 触发 %d 条规则',
            tick.data?.tickCount ?? '?',
            triggered,
          )
        }
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err)
        ctx.logger.warn('[scheduled-rule-registry] evaluate 异常: %s', detail)
      }
      try {
        processIntentions(ctx, bus)
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err)
        ctx.logger.warn('[scheduled-rule-registry] intention tick 异常: %s', detail)
      }
      void deliverDueReminders(ctx, bus).catch(err => ctx.logger.warn('[scheduled-rule-registry] reminder tick failed: %s', err instanceof Error ? err.message : String(err)))
    },
  )

  // 5. dispose 钩子
  return () => {
    disposed = true
    unsubscribe()
    ctx.logger.info('[scheduled-rule-registry] 已关闭，unsubscribe')
  }
}

/**
 * 必需依赖：EventBus。cordis inject 门控。
 */
scheduledRuleRegistry.inject = ['eventBus']
