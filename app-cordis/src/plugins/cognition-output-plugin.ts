/**
 * Orca Cognition Output Plugin —— Runtime output boundary（Phase C）
 *
 * 职责：
 * - 订阅 'orca/cognition-output' 事件
 * - 根据 outputType 分发到正确的 consumer
 * - text/reply → Feishu sendToChat
 * - error → 记录 error 日志（后续阶段可扩展为告警）
 * - observation → 记录 debug 日志（后续阶段可接入 Memory/Reflection）
 *
 * 设计原则（Phase C）：
 * - CognitionCore 不知道 Feishu 的存在（通过事件边界解耦）
 * - CognitionCore 不知道 ActionExecutor 的存在
 * - 本 plugin 负责"认知结果如何到达用户"这个职责
 * - 当前只处理 text/reply（Feishu reply）
 *
 * 不做（Phase C）：
 * - 不处理 observation 类输出（Phase C+ 接入 Memory/Reflection）
 * - 不处理 error 告警（Phase C+ 接入告警系统）
 * - 不做模型路由 / 多 consumer 分发
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { OrcaConfig } from '../config.js'
import type { Decision } from '../types/decision.js'
import type { CognitionOutput, CognitionActionIntent } from '../context.js'
import type { SendResult } from '../types/conversation.js'

const IDEMPOTENCY_TTL_MS = 30 * 60 * 1000
const MAX_IDEMPOTENCY_KEYS = 1024

/**
 * Cognition Output Plugin
 *
 * @param ctx Cordis Context
 * @param config Orca runtime config（用于读取 ORCA_RUNTIME_ENABLED 等）
 */
export function cognitionOutputPlugin(ctx: Context, config: OrcaConfig) {
  // 只在 Runtime 启用时处理 cognition output
  // （Runtime 未启用时，Legacy Agent path 直接调 LLM，不需要这个 handler）
  if (!config.runtime.enabled) {
    ctx.logger.debug('[cognition-output] Runtime 未启用，跳过 cognition output handler')
    return
  }

  const feishu = (ctx as { feishu?: { sendToChat(chatId: string, text: string): Promise<string | undefined> } }).feishu
  const sentIdempotencyKeys = new Map<string, number>()
  const inFlightIdempotencyKeys = new Set<string>()

  const unsubscribe = ctx.on('orca/cognition-output', (output: CognitionOutput) => {
    try {
      switch (output.outputType) {
        case 'text/reply':
          void handleTextReply(output, feishu, ctx, sentIdempotencyKeys, inFlightIdempotencyKeys)
          break
        case 'error':
          ctx.logger.warn('[cognition-output] cognition error output: cognitionId=%s error=%s',
            output.cognitionId, output.output)
          break
        case 'observation':
          ctx.logger.debug('[cognition-output] cognition observation: cognitionId=%s output=%s',
            output.cognitionId, output.output.slice(0, 80))
          break
        // Phase D：action 类型输出 → 转换为 Decision → emit 'orca/decision'
        case 'action':
          if (output.actionIntent) {
            // Cognition-level control actions are not executable skills.
            // no_action means "do not use a skill, but tell the user why";
            // silent means "do not produce a user-visible reply".
            if (output.actionIntent.action === 'silent') break
            if (output.actionIntent.action === 'no_action') {
              void handleTextReply({
                ...output,
                outputType: 'text/reply',
                output: output.actionIntent.reason,
              }, feishu, ctx, sentIdempotencyKeys, inFlightIdempotencyKeys)
              break
            }
            const executor = ctx.get('actionExecutor') as { registry?: { get(action: string): unknown } } | undefined
            const catalog = ctx.get('skillCatalog') as { validateAction(skillId: string | undefined, action: string): { ok: true } | { ok: false; error: string }; resolveAction?(action: string): string | undefined } | undefined
            const resolvedSkillId = catalog?.resolveAction?.(output.actionIntent.action)
            const suppliedSkillId = output.actionIntent.skillId
            const skillId = suppliedSkillId && resolvedSkillId === suppliedSkillId ? suppliedSkillId : undefined
            const validation = catalog?.validateAction(skillId, output.actionIntent.action)
            if (validation && !validation.ok) {
              ctx.logger.warn('[cognition-output] action validation rejected: action=%s reason=%s', output.actionIntent.action, validation.error)
              // 将运行时校验错误作为内部结果回馈 CognitionCore，让模型按
              // 同一会话重新生成；不要执行 no_action，否则 sourceEventId
              // 指向内部事件，ActionExecutor 无法路由回原 Dashboard。
              const eventBus = ctx.get('eventBus') as {
                publish(input: { source: string; type: string; data: Record<string, unknown>; priority?: number; sessionId?: string }): void
              } | undefined
              if (eventBus && (output.dashboardMessageId || output.chatId)) {
                eventBus.publish({
                  source: 'internal',
                  type: 'action-result',
                  data: {
                    action: output.actionIntent.action,
                    success: false,
                    message: `运行时拒绝了 Action：${validation.error}。请根据可用 Action 清单重新生成；不要执行任何未注册或技能 ID 不匹配的 Action。`,
                    dashboardMessageId: output.dashboardMessageId,
                    chatId: output.chatId,
                  },
                  priority: 1,
                  sessionId: output.channelSessionId,
                })
              } else {
                ctx.logger.warn('[cognition-output] validation error cannot be routed back to source session')
              }
              break
            }
            const registered = executor?.registry?.get(output.actionIntent.action)
            if (!registered) {
              ctx.logger.warn('[cognition-output] unknown action rejected: action=%s cognitionId=%s',
                output.actionIntent.action, output.cognitionId)
              const decision = cognitionIntentToDecision({
                ...output.actionIntent,
                action: 'no_action',
                reason: `unknown-action:${output.actionIntent.action}`,
              })
              ctx.emit('orca/decision', decision)
              break
            }
            const decision = cognitionIntentToDecision({
              ...output.actionIntent, skillId,
              reason: Object.prototype.hasOwnProperty.call(output.actionIntent, 'arguments')
                ? JSON.stringify(output.actionIntent.arguments)
                : output.actionIntent.reason,
            })
            ctx.emit('orca/decision', decision)
            ctx.logger.info('[cognition-output] action intent → decision: action=%s decisionId=%s',
              decision.action, decision.decisionId)
          } else {
            ctx.logger.warn('[cognition-output] action output without actionIntent: cognitionId=%s',
              output.cognitionId)
          }
          break
        default:
          ctx.logger.debug('[cognition-output] unknown output type: %s', (output as { outputType: string }).outputType)
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      ctx.logger.warn('[cognition-output] 处理 cognition output 异常: %s', detail)
    }
  })

  ctx.logger.info('[cognition-output] 已启动，Runtime enabled，订阅 orca/cognition-output')

  return () => {
    ctx.logger.info('[cognition-output] 关闭')
    unsubscribe()
  }
}

/**
 * 将 CognitionActionIntent 转换为 legacy Decision（Phase D 局部兼容转换）
 *
 * 这是当前复用的 compatibility path，不是永久架构抽象。
 * 未来删除 DecisionEngine 时，只需修改这个局部转换函数。
 */
function cognitionIntentToDecision(intent: CognitionActionIntent): Decision {
  return {
    decisionId: randomUUID(),
    attentionId: intent.attentionId,
    ruleId: 'cognition',
    action: intent.action as Decision['action'],
    priority: 'normal',
    reason: intent.reason,
    source: 'cognition',
    eventId: intent.eventId,
    decidedAt: Date.now(),
  }
}

/**
 * 处理 text/reply 类输出
 * - 从 CognitionOutput.chatId 获取目标会话
 * - 通过 feishu.sendToChat() 回复用户
 *
 * 如果 chatId 不可用（来自非飞书源的 cognition），跳过发送（避免错误路由）
 */
async function handleTextReply(
  output: CognitionOutput,
  feishu: { sendToChat(chatId: string, text: string): Promise<string | undefined> } | undefined,
  ctx: Context,
  sentIdempotencyKeys: Map<string, number>,
  inFlightIdempotencyKeys: Set<string>,
): Promise<void> {
  let result: SendResult = { status: 'unknown', ok: false, error: 'send not attempted', retryable: true }
  const now = Date.now()
  for (const [key, timestamp] of sentIdempotencyKeys) if (now - timestamp > IDEMPOTENCY_TTL_MS) sentIdempotencyKeys.delete(key)
  while (sentIdempotencyKeys.size > MAX_IDEMPOTENCY_KEYS) sentIdempotencyKeys.delete(sentIdempotencyKeys.keys().next().value as string)
  if (sentIdempotencyKeys.has(output.idempotencyKey)) {
    ctx.emit('orca/cognition-sent', output, { status: 'sent', ok: true })
    return
  }
  if (inFlightIdempotencyKeys.has(output.idempotencyKey)) {
    ctx.emit('orca/cognition-sent', output, { status: 'unknown', ok: false, error: 'send already in flight', retryable: false })
    return
  }
  inFlightIdempotencyKeys.add(output.idempotencyKey)
  const finish = () => { inFlightIdempotencyKeys.delete(output.idempotencyKey) }
  if (output.dashboardMessageId) {
    const eventBus = ctx.get('eventBus') as
      | { publish(input: { source: string; type: string; data: Record<string, unknown>; priority?: number; sessionId?: string }): void }
      | undefined
    try {
      if (!eventBus) {
        result = { status: 'unknown', ok: false, error: 'Dashboard EventBus unavailable', retryable: true }
      } else eventBus.publish({
        source: 'orca',
        type: 'dashboard-reply',
        data: {
          id: output.messageId,
          correlationId: output.dashboardMessageId,
          reply: output.output,
          sessionId: output.channelSessionId,
          messageId: output.messageId,
          sequence: output.sequence,
          idempotencyKey: output.idempotencyKey,
          next: output.continuation,
        },
        priority: 1,
        sessionId: output.channelSessionId,
      })
      if (eventBus) result = { status: 'sent', ok: true }
    } catch (error) {
      result = { status: 'failed', ok: false, error: error instanceof Error ? error.message : String(error), retryable: true }
    }
    ctx.logger.info('[cognition-output] reply dispatched channel=dashboard sessionId=%s requestId=%s',
      output.channelSessionId ?? '(unknown)', output.requestId)
    if (result.ok) sentIdempotencyKeys.set(output.idempotencyKey, Date.now())
    finish()
    ctx.emit('orca/cognition-sent', output, result)
    return
  }

  if (!output.chatId) {
    // 这个 cognition 不是由飞书消息触发的，跳过 Feishu reply
    // （后续阶段，非飞书来源的 output 可以通过其他 adapter 处理）
    ctx.emit('orca/cognition-sent', output, { status: 'failed', ok: false, error: 'chatId unavailable', retryable: false })
    return
  }

  if (!feishu?.sendToChat) {
    // feishu service 不可用，跳过发送
    ctx.emit('orca/cognition-sent', output, { status: 'unknown', ok: false, error: 'Feishu sender unavailable', retryable: true })
    return
  }

  // 避免空输出
  if (!output.output.trim()) {
    ctx.emit('orca/cognition-sent', output, { status: 'failed', ok: false, error: 'empty output', retryable: false })
    return
  }

  try {
    const externalMessageId = await feishu.sendToChat(output.chatId, output.output)
    result = { status: 'sent', ok: true, externalMessageId }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    const httpFailure = /http \d{3}/i.test(detail)
    result = { status: httpFailure ? 'failed' : 'unknown', ok: false, error: detail, retryable: !httpFailure || /http (408|429|5\d\d)/i.test(detail) }
    ctx.logger.warn('[cognition-output] Feishu sendToChat failed: %s', detail)
  }
  if (result.ok && output.channelSessionId) {
    const eventBus = ctx.get('eventBus') as {
      publish(input: { source: string; type: string; data: Record<string, unknown>; priority?: number; sessionId?: string }): void
    } | undefined
    eventBus?.publish({
      source: 'orca',
      type: 'conversation-reply',
      data: { text: output.output, role: 'assistant' },
      priority: 1,
      sessionId: output.channelSessionId,
    })
  }
  if (result.ok) sentIdempotencyKeys.set(output.idempotencyKey, Date.now())
  finish()
  ctx.emit('orca/cognition-sent', output, result)
  ctx.logger.info('[cognition-output] reply dispatched channel=feishu sessionId=%s requestId=%s',
    output.channelSessionId ?? '(unknown)', output.requestId)
}
